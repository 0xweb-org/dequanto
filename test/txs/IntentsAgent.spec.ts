import { UTest } from 'atma-utest';
import { IntentAccount } from 'dequanto/models/TAccount';
import { TEth } from 'dequanto/models/TEth';
import { IntentsAgent } from 'dequanto/txs/agents/IntentsAgent';
import { TxWriterAccountAgents } from 'dequanto/txs/agents/TxWriterAccountAgents';
import { TxWriter } from 'dequanto/txs/TxWriter';
import { TxDataBuilder } from 'dequanto/txs/TxDataBuilder';
import { $file } from 'dequanto/utils/$file';
import { File, Directory } from 'atma-io';
import { $promise } from 'dequanto/utils/$promise';
import { $crypto } from 'dequanto/utils/$crypto';
import { $logger } from 'dequanto/utils/$logger';
import { $abiParser } from 'dequanto/utils/$abiParser';
import { TimelockAgent } from 'dequanto/txs/agents/TimelockAgent';
import { TimelockService } from 'dequanto/services/TimelockService/TimelockService';
import { $contract } from 'dequanto/utils/$contract';

const account: IntentAccount = {
    type: 'intent', address: '0x1111111111111111111111111111111111111111',
};
const tx = { to: '0x2222222222222222222222222222222222222222' as const, value: 5n };
const receipt = {
    transactionHash: `0x${'ab'.repeat(32)}`, status: 1, blockNumber: 10,
    transactionIndex: 0n, gasUsed: 21_000n, cumulativeGasUsed: 21_000n,
    effectiveGasPrice: 1n, logs: [],
} as TEth.TxReceipt;
let dir = `test/.intents-agent-${await $crypto.randomUUID()}/`;
let paths = { intents: `${dir}intents.json`, receipts: `${dir}receipts.json` };
let agent = new IntentsAgent({ paths });

const defaultAgent = TxWriter.DEFAULTS.agent;

function outer() {
    const client = { chainId: 1, platform: 'eth' } as any;
    const builder = new TxDataBuilder(client, account, { ...tx });
    builder.ensureGas = async () => { throw new Error('Must not estimate gas'); };
    builder.ensureNonce = async () => { throw new Error('Must not request a nonce'); };
    builder.signToString = async () => { throw new Error('Must not sign'); };
    return TxWriter.create(client, builder, account);
}

UTest.create({
    $config: { timeout: 10_000 },
    async $after() {
        TxWriter.DEFAULTS.agent = defaultAgent;
        await Directory.removeAsync(dir);
    },
    async 'selects address-only intent accounts and persists unique requests'() {
        eq_(agent.supports(account), true);
        eq_(agent.supports({ type: 'eoa', address: account.address }), false);
        eq_(agent.supports(account.address), false);
        eq_(TxWriterAccountAgents.get(account) instanceof IntentsAgent, true);
        const [first, second] = await Promise.all([agent.save(tx), agent.save(tx)]);
        notEq_(first.key, second.key);
        const entries = await File.readAsync(paths.intents, { cached: false });
        eq_(entries.length, 2);
        eq_(entries[0].tx.value, '0x5');
        deepEq_(entries[0].abis, []);
        // A handler removes one request; a later save must not restore it.
        await File.writeAsync(paths.intents, [entries[1]]);
        eq_((await agent.getIntents()).length, 1);
        await agent.save(tx);
        eq_((await File.readAsync(paths.intents, { cached: false })).length, 2);
        await agent.remove(second.key);
        eq_((await File.readAsync(paths.intents, { cached: false})).length, 1);
    },
    async 'persists the builder ABI with the intent'() {
        const outerWriter = outer();
        const abi = $abiParser.parseMethod('function setValue(uint256 value) view returns (uint256 result)');
        outerWriter.builder.abi = [abi, $abiParser.parseMethod('function unrelated()')];
        outerWriter.builder.setInputDataWithABI(abi, 42n);
        const writer = await agent.process(account as any, account, outerWriter);
        const saved = (await File.readAsync(paths.intents, { cached: false })).at(-1);
        deepEq_(saved.abis, ['function setValue(uint256 value) view returns (uint256 result)']);
        await File.writeAsync(paths.receipts, [{ key: saved.key, receipt }]);
        await writer.onCompleted;
    },
    async 'preserves nested payload ABIs when a timelock wraps the call'() {
        const outerWriter = outer();
        const payloadAbi = $abiParser.parseMethod('function setValue(uint256 value)');
        const wrapperAbi = $abiParser.parseMethod('function relay(bytes data)');
        outerWriter.builder.abi = [wrapperAbi];
        const payload = outer();
        payload.builder.abi = [payloadAbi];
        payload.builder.setInputDataWithABI(payloadAbi, 42n);
        outerWriter.parentWriter = payload;
        outerWriter.builder.setInputDataWithABI(wrapperAbi, payload.builder.data.data);
        outerWriter.client.getTransactionReceipt = async () => receipt;
        outerWriter.client.getBlock = async () => ({ timestamp: 1 }) as any;
        outerWriter.client.getBlockNumber = async () => receipt.blockNumber;
        const processData = TimelockService.prototype.processData;
        TimelockService.prototype.processData = async function (sender, builder) {
            // Build real schedule calldata, but complete through the file transport without RPC.
            const timelock = this['timelock'];
            const zero = `0x${'00'.repeat(32)}` as TEth.Hex;
            const schedule = await timelock.$config({ send: 'manual' }).schedule(
                sender, builder.data.to, 0n, builder.data.data, zero, zero, 0n,
            );
            const writer = await agent.process(account as any, account, schedule);
            const saved = (await File.readAsync(paths.intents, { cached: false })).at(-1);
            eq_(schedule.parentWriter, outerWriter);
            deepEq_(saved.abis, [
                'function schedule(address target, uint256 value, bytes data, bytes32 predecessor, bytes32 salt, uint256 delay)',
                'function relay(bytes data)',
                'function setValue(uint256 value)',
            ]);
            eq_(JSON.stringify(schedule.toJSON()).includes('parentWriter'), false);
            await File.writeAsync(paths.receipts, [{ key: saved.key, receipt }]);
            await writer.onCompleted;
            return { status: 'completed', tx: receipt.transactionHash } as any;
        };
        try {
            const writer = await new TimelockAgent().process(account as any, {
                type: 'timelock', address: tx.to, operator: account,
            } as any, outerWriter);
            await writer.onCompleted;
            deepEq_(outerWriter.builder.abi, [wrapperAbi]);
        } finally {
            TimelockService.prototype.processData = processData;
        }
    },
    'resolves matching ABIs locally then from the registry'() {
        const builder = outer().builder;
        const abi = $abiParser.parseMethod('function intentRegistryFallback(uint256 value)');
        const getFlattened = $contract.store.getFlattened;
        $contract.store.getFlattened = () => [abi];
        try {
            builder.setInputDataWithABI(abi, 1n);
            eq_(builder.getABI(), abi);
            builder.abi = [$abiParser.parseMethod('function unrelated()')];
            eq_(builder.getABI(), abi);
            const local = { ...abi, inputs: [{ name: 'localValue', type: 'uint256' }] };
            builder.abi.push(local);
            eq_(builder.getABI(), local);
            builder.data.input = builder.data.data;
            delete builder.data.data;
            eq_(builder.getABI(), local);
            builder.data.input = '0x';
            eq_(builder.getABI(), null);
            builder.data.input = '0x12345678';
            eq_(builder.getABI(), null);
        } finally {
            $contract.store.getFlattened = getFlattened;
        }
    },
    async 'file helper awaits filters and propagates handler errors'() {
        const path = `${dir}filter.json`;
        // atma-io's JSON write hook handles objects; write this scalar fixture as raw JSON.
        await File.writeAsync(path, 'false', { skipHooks: true });
        let calls = 0;
        const result = await $file.waitForObject<boolean, number>(path, async value => {
            eq_(value, false);
            await $promise.wait(5);
            return ++calls === 1 ? null : 0;
        }, { intervalMs: 5 });
        eq_(calls, 2);
        eq_(result, 0);
        const expectedError = new SyntaxError('Filter failed');
        let { error } = await $promise.caught($file.waitForObject(path, async () => {
            throw expectedError;
        }));
        eq_(error, expectedError);
    },
    async 'notifies handlers after persistence and supports unsubscribe'() {
        let keys: string[] = [];
        let persisted = false;
        const unsubscribe = agent.onIntentCreated(async intent => {
            const entries = await File.readAsync(paths.intents, { cached: false });
            persisted = entries.some(x => x.key === intent.key);
            keys.push(intent.key);
        });
        try {
            const intent = await agent.save(tx);
            await $promise.waitForTrue(() => keys.length === 1, { timeoutMs: 2_000, intervalMs: 20 });
            eq_(keys[0], intent.key);
            eq_(persisted, true);
            unsubscribe();
            await agent.save(tx);
            eq_(keys.length, 1);
        } finally {
            unsubscribe();
        }
    },
    async 'hook failures and pending hooks do not prevent receipt completion'() {
        const expectedError = new Error('Could not launch browser');
        const logged: unknown[][] = [];
        const logError = $logger.error;
        $logger.error = (...args) => { logged.push(args); };
        let release: () => void;
        const pending = new Promise<void>(resolve => { release = resolve; });
        const unsubscribePending = agent.onIntentCreated(() => pending);
        const unsubscribeSync = agent.onIntentCreated(() => { throw expectedError; });
        const unsubscribeAsync = agent.onIntentCreated(async () => { throw expectedError; });
        let calls = 0;
        const unsubscribeHandler = agent.onIntentCreated(async intent => {
            calls++;
            await File.writeAsync(paths.receipts, [{ key: intent.key, receipt }]);
        });
        try {
            const writer = await agent.process(account as any, account, outer());
            eq_((await writer.onCompleted).transactionHash, receipt.transactionHash);
            eq_(calls, 1);
            eq_(logged.length, 2);
            eq_(logged[0][1], expectedError);
            eq_(logged[1][1], expectedError);
        } finally {
            release();
            unsubscribePending();
            unsubscribeSync();
            unsubscribeAsync();
            unsubscribeHandler();
            $logger.error = logError;
        }
    },
    async 'ignores unrelated receipts and waits for the matching completed entry'() {
        const writer = await agent.process(account as any, account, outer());
        const entries = await agent.getIntents();
        const saved = entries[entries.length - 1];
        let completed = false;
        writer.onCompleted.then(() => { completed = true; });
        await File.writeAsync(paths.receipts, [{ key: 'unrelated', receipt }, { key: saved.key }]);
        await $promise.wait(350);
        eq_(completed, false);
        // An external writer may briefly leave incomplete JSON.
        await File.writeAsync(paths.receipts, '[', { skipHooks: true });
        await $promise.wait(350);
        eq_(completed, false);
        await File.writeAsync(paths.receipts, [{ key: 'unrelated', receipt }, { key: saved.key, receipt }]);
        const result = await writer.onCompleted;
        eq_(await writer.onSent, receipt.transactionHash);
        eq_(writer.receipt, result);
        eq_(result.gasUsed, 21_000n);
        eq_(writer.tx.hash, receipt.transactionHash);
    },
    async 'handles receipts written before the watcher starts'() {
        const save = agent.save.bind(agent);
        agent.save = async tx => {
            const intent = await save(tx);
            await File.writeAsync(paths.receipts, [{ ...intent, receipt }]);
            return intent;
        };
        try {
            const writer = await agent.process(account as any, account, outer());
            eq_((await writer.onCompleted).transactionHash, receipt.transactionHash);
        } finally {
            agent.save = save;
        }
    },
    async 'resolves onSent from the hash and polls RPC until mined'() {
        const outerWriter = outer();
        let calls = 0;
        let mined = false;
        outerWriter.client.getTransactionReceipt = async hash => {
            eq_(hash, receipt.transactionHash);
            calls++;
            return mined ? receipt : null;
        };
        const writer = await agent.process(account as any, account, outerWriter);
        const intent = (await agent.getIntents()).at(-1);
        let completed = false;
        let hashEvents = 0;
        writer.onCompleted.then(() => { completed = true; });
        writer.on('transactionHash', () => { hashEvents++; });
        await File.writeAsync(paths.receipts, [
            { key: 'unrelated', transactionHash: '0xdead' },
        ]);
        await agent.finalizeIntent({ ...intent, receipt: null, transactionHash: receipt.transactionHash });
        eq_((await agent.getIntents()).some(x => x.key === intent.key), false);
        const receipts = await File.readAsync(paths.receipts, { cached: false });
        eq_(receipts.length, 2);
        eq_(receipts[1].transactionHash, receipt.transactionHash);
        eq_(await writer.onSent, receipt.transactionHash);
        await $promise.waitForTrue(() => calls >= 2, { intervalMs: 20, timeoutMs: 2_000 });
        eq_(completed, false);
        eq_(hashEvents, 1);
        mined = true;
        eq_((await writer.onCompleted).transactionHash, receipt.transactionHash);
        eq_(hashEvents, 1);
    },
    async 'prefers a file receipt over an RPC lookup'() {
        const outerWriter = outer();
        let calls = 0;
        outerWriter.client.getTransactionReceipt = async () => {
            calls++;
            throw new Error('RPC must not be used when a receipt is supplied');
        };
        const writer = await agent.process(account as any, account, outerWriter);
        const intent = (await agent.getIntents()).at(-1);
        await File.writeAsync(paths.receipts, [{ key: intent.key, transactionHash: receipt.transactionHash, receipt }]);
        eq_((await writer.onCompleted).transactionHash, receipt.transactionHash);
        eq_(calls, 0);
    },
    async 'routes out-of-order receipts to concurrent writers'() {
        await File.removeAsync(paths.receipts);
        const first = await agent.process(account as any, account, outer());
        const second = await agent.process(account as any, account, outer());
        const intents = (await agent.getIntents()).slice(-2);
        let firstCompleted = false;
        first.onCompleted.then(() => { firstCompleted = true; });
        await $promise.wait(300);
        eq_(firstCompleted, false);
        const secondReceipt = { ...receipt, transactionHash: `0x${'cd'.repeat(32)}` };
        await File.writeAsync(paths.receipts, [{ key: intents[1].key, receipt: secondReceipt }]);
        eq_((await second.onCompleted).transactionHash, secondReceipt.transactionHash);
        eq_(firstCompleted, false);
        const replacement = `${dir}receipts.tmp.json`;
        await File.writeAsync(replacement, [
            { key: intents[1].key, receipt: secondReceipt },
            { key: intents[0].key, receipt },
        ]);
        await File.renameAsync(replacement, 'receipts.json');
        eq_((await first.onCompleted).transactionHash, receipt.transactionHash);
    },
    async 'rejects missing submission results and retains other receipt entries'() {
        agent.storeReceipts.cleanCache();
        const intent = await agent.save(tx);
        let { error } = await $promise.caught(agent.finalizeIntent(intent));
        notEq_(error, null);
        eq_(/receipt or transactionHash is expected/.test(error?.message ?? ''), true);
        const nullResult = await $promise.caught(agent.finalizeIntent({ ...intent, receipt: null, transactionHash: null }));
        notEq_(nullResult.error, null);
        eq_((await agent.getIntents()).some(x => x.key === intent.key), true);
        await File.writeAsync(paths.receipts, [{ key: 'external', receipt }]);
        await agent.finalizeIntent({ ...intent, receipt });
        eq_((await agent.getIntents()).some(x => x.key === intent.key), false);
        const receipts = await File.readAsync(paths.receipts, { cached: false });
        eq_(receipts.length, 2);
        eq_(receipts[1].key, intent.key);
    },
    async 'completes TxWriter without signing or RPC preparation'() {
        await agent.removeAll();
        TxWriter.DEFAULTS.agent = agent;
        const writer = outer().send();
        const intent = await $promise.waitForObject(async () => {
            const entries = await agent.getIntents();
            const item = entries.find(x => x.type === 'tx' && x.tx.from === account.address);
            return [null, item?.type === 'tx' ? item : null];
        }, { intervalMs: 20, timeoutMs: 2_000 });
        notEq_(intent, null, 'Intent was saved');
        eq_(intent.tx.from, account.address);
        await File.writeAsync(paths.receipts, [{ ...intent, receipt }]);
        eq_((await writer.wait()).transactionHash, receipt.transactionHash);
        eq_(await writer.onSent, receipt.transactionHash);
        let { error } = await $promise.caught(agent.process({} as any, { type: 'intent' }, outer()));
        notEq_(error, null);
        eq_(/address is required/.test(error?.message ?? ''), true);
    },
});
