import { UTest } from 'atma-utest';
import { ClientDebugMethods } from 'dequanto/clients/debug/ClientDebugMethods';
import { Web3Client } from 'dequanto/clients/Web3Client';
import { $traces } from 'dequanto/utils/$traces';
import { $abiProvider } from 'dequanto/utils/$abiProvider';
import { $abiUtils } from 'dequanto/utils/$abiUtils';
import { $abiCoder } from 'dequanto/abi/$abiCoder';
import { $promise } from 'dequanto/utils/$promise';
import { TEth } from 'dequanto/models/TEth';

const hash = `0x${'ab'.repeat(32)}` as TEth.Hex;
const address = '0x0000000000000000000000000000000000000001';
const nested = '0x0000000000000000000000000000000000000002';
const abi = [$abiUtils.parseAbi('function echo(uint256 value) returns (uint256)')];
const input = `${$abiUtils.getMethodSignature(abi[0])}${$abiCoder.encode(['uint256'], [42n]).slice(2)}`;
const output = $abiCoder.encode(['uint256'], [43n]);
const word = (n: number) => n.toString(16).padStart(64, '0');

function fixture() {
    const requests = [];
    const state = {
        tx: { hash, blockHash: hash, blockNumber: 1, to: address, input },
        trace: {
            failed: false,
            returnValue: output.slice(2),
            structLogs: [
                { depth: 1, op: 'CALL', stack: [word(32), word(0), word(36), word(0), word(0), word(2), word(100_000)], memory: input.slice(2).padEnd(128, '0').match(/.{64}/g) },
                { depth: 2, op: 'RETURN', stack: [word(32), word(0)], memory: [output.slice(2)] },
                { depth: 1, op: 'STOP', stack: [], memory: [] },
            ],
        },
        error: null as any,
    };
    const rpc = {
        async eth_getTransactionByHash(value) {
            eq_(value, hash);
            return state.tx;
        },
        async request(request) {
            requests.push(request);
            if (state.error) {
                throw state.error;
            }
            return state.trace;
        },
    };
    const client = Object.create(Web3Client.prototype) as Web3Client;
    Object.assign(client, {
        platform: 'polygon',
        pool: { async call(fn) { return fn({ rpc }); } },
    });
    Object.defineProperty(client, 'debug', { value: new ClientDebugMethods(client, {}) });
    return { client, state, requests };
}

UTest.create({
    async 'decodes mined and nested calls using the source network'() {
        const { client, requests } = fixture();
        const original = $abiProvider.getAbi;
        const addresses = [];
        $abiProvider.getAbi = async (target, network) => {
            eq_(network, 'polygon');
            addresses.push(target);
            return { abi };
        };
        try {
            const result = await $traces.loadTransaction(client, { hash });
            eq_(result.call.method, 'echo');
            deepEq_(result.call.args, { value: '42' });
            eq_(result.call.return, '43');
            eq_(result.call.calls[0].to, nested);
            deepEq_(result.call.calls[0].args, { value: '42' });
            eq_(result.call.calls[0].return, '43');
            deepEq_(addresses, [address, nested]);
            deepEq_(JSON.parse(JSON.stringify(result)), result);
            eq_(result.formatted.includes('\u001b'), false);
            eq_(result.formatted.includes(address), true);
            deepEq_(requests, [{ method: 'debug_traceTransaction', params: [hash, { disableStack: false, disableMemory: false, enableMemory: true }] }]);
        } finally {
            $abiProvider.getAbi = original;
        }
    },
    async 'honors custom ABI lookup and keeps load behavior'() {
        const { client, state } = fixture();
        const getABI = async () => ({ abi });
        const mined = await $traces.loadTransaction(client, { hash, getABI });
        const existing = await $traces.load(client, { tx: state.tx as any, traces: { ...state.trace, returnValue: output } as any, getABI });
        deepEq_(mined, existing);
    },
    async 'retains unknown ABI raw bytes, reverts, and creation'() {
        const { client, state } = fixture();
        const getABI = async () => { throw new Error('Unknown ABI'); };
        let result = await $traces.loadTransaction(client, { hash, getABI });
        eq_(result.call.input, input);
        eq_(result.call.return, output);
        eq_(result.call.abi, null);
        state.trace.failed = true;
        state.trace.returnValue = '08c379a0';
        result = await $traces.loadTransaction(client, { hash, getABI });
        eq_(result.call.failed, true);
        eq_(result.call.return, '0x08c379a0');
        eq_(result.formatted.includes('[FAILED]'), true);
        state.tx.to = null;
        state.trace.failed = false;
        result = await $traces.loadTransaction(client, { hash, getABI });
        eq_(result.call.type, 'CREATE');
        eq_(result.call.to, null);
        eq_(result.call.input, input);
        deepEq_(JSON.parse(JSON.stringify(result)), result);
    },
    async 'rejects missing and pending transactions before tracing'() {
        for (const tx of [null, { blockNumber: null, blockHash: null }]) {
            const { client, state, requests } = fixture();
            state.tx = tx as any;
            const { error } = await $promise.caught($traces.loadTransaction(client, { hash }));
            eq_(error.message.includes(tx == null ? 'not found' : 'pending'), true);
            eq_(requests.length, 0);
        }
    },
    async 'preserves RPC failures and explains unavailable tracing or state'() {
        for (const [message, code, expected] of [
            ['Method not found', -32601, 'unsupported'],
            ['missing trie node 0x1234', -32000, 'Historical state'],
            ['execution timeout', -32000, null],
            ['invalid parameters', -32602, null],
            ['connection reset', 'ECONNRESET', null],
        ]) {
            const { client, state, requests } = fixture();
            state.error = Object.assign(new Error(message as string), { code, data: 'details' });
            const { error } = await $promise.caught($traces.loadTransaction(client, { hash }));
            if (expected) {
                eq_(error.message.includes(expected), true);
                eq_(error.cause, state.error);
            } else {
                eq_(error, state.error);
            }
            eq_(requests.length, 1);
        }
    },
    async 'rejects callTracer output and incomplete opcode logs'() {
        for (const trace of [{ type: 'CALL' }, { structLogs: [{ op: 'STOP', depth: 1 }] }]) {
            const { client, state } = fixture();
            state.trace = trace as any;
            const { error } = await $promise.caught($traces.loadTransaction(client, { hash }));
            eq_(error.message.includes('debug_traceTransaction'), true);
        }
    },
    async 'preserves existing trace API formats'() {
        const { client, requests, state } = fixture();
        eq_(await client.getTransactionTrace(hash), state.trace);
        deepEq_(requests[0].params[1], { disableStack: false, disableMemory: false, enableMemory: true });
        state.trace = { type: 'CALL', calls: [] } as any;
        eq_(await client.debug.getTransactionTrace(hash), state.trace);
        deepEq_(requests[1].params, [hash, { tracer: 'callTracer' }]);
    },
});
