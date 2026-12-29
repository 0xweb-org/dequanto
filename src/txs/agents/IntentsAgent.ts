import { env } from 'atma-io';
import { JsonArrayStore } from 'dequanto/json/JsonArrayStore';
import { TEth } from 'dequanto/models/TEth';
import { $crypto } from 'dequanto/utils/$crypto';
import { $require } from 'dequanto/utils/$require';
import { ITxWriterAccountAgent } from './TxWriterAccountAgents';
import { TAccount, EoAccount } from 'dequanto/models/TAccount';
import { TxWriter, ITxWriterEmitter, ITxWriterEvents, ITxWriterTransaction } from '../TxWriter';
import { class_Dfr, class_EventEmitter } from 'atma-utils';
import { $date } from 'dequanto/utils/$date';
import { $file } from 'dequanto/utils/$file';
import { $promise } from 'dequanto/utils/$promise';
import { $logger } from 'dequanto/utils/$logger';
import { TAbiItem } from 'dequanto/types/TAbi';
import { FunctionFragment } from 'dequanto/abi/fragments';



export type TIntentAccount = {
    type: 'eoa' | 'safe' | 'timelock'
    address: TEth.Address
    operator?: TIntentAccount
}

/** Public submission snapshot. Safe and scheduling hashes never signal TxWriter.onSent. */
export interface IIntentSubmission {
    action: 'safe-propose' | 'safe-confirm' | 'safe-execute' | 'timelock-schedule' | 'timelock-execute'
    status: 'proposed' | 'confirmed' | 'submitted' | 'scheduled' | 'ready' | 'executed' | 'failed'
    account: TIntentAccount
    safeTxHash?: TEth.Hex
    confirmations?: number
    threshold?: number
    operationId?: TEth.Hex
    salt?: TEth.Hex
    predecessor?: TEth.Hex
    delay?: number
    readyAt?: number
    scheduleTransactionHash?: TEth.Hex
    transactionHash?: TEth.Hex
}

export interface IIntentResult {
    key: string
    submission?: IIntentSubmission
    transactionHash?: TEth.Hex
    receipt?: TEth.TxReceipt
}

export interface ITxIntent {
    key: string
    type: 'tx'
    parentIntent: string | null
    account?: TIntentAccount
    tx: TEth.TxLike
    abis?: string[]
    submission?: IIntentSubmission
}

export interface IGroupIntent {
    key: string
    type: 'group'
    account: TIntentAccount
    intents: (ITxIntent & { parentIntent: string })[]
    submission?: IIntentSubmission
}

export type TIntent = ITxIntent | IGroupIntent;

/**
 * Queues unsigned transactions from `intent` accounts for an external handler.
 * The handler signs and submits each `{ key, tx, abis }` entry, then writes
 * `{ key, transactionHash }` or `{ key, receipt }` with the same key to the receipts array.
 * When only a hash is available, polls RPC until the transaction receipt is mined.
 * Defaults to `.dequanto/tx-intents.json` and `.dequanto/tx-receipts.json`
 * under the application-data directory; no private key is required.
 */
export class IntentsAgent implements ITxWriterAccountAgent {
    private events = new class_EventEmitter<{
        intentCreated: (intent: TIntent) => void
    }>();

    // Read fresh snapshots: an external handler can update either file.
    public storeIntents: JsonArrayStore<TIntent>;
    public storeReceipts: JsonArrayStore<IIntentResult>;

    private createStore<T extends { key: string }>(path: string) {
        return new JsonArrayStore<T>({
            path,
            key: x => x.key!,
            serialize: x => JSON.parse(JSON.stringify(x, function (key, value) {
                const original = this[key];
                return typeof original === 'bigint' ? `0x${original.toString(16)}` : value;
            })),
        });
    }

    constructor(options?: {
        paths?: {
            intents?: string
            receipts?: string
        }
    }) {
        this.setPaths({
            intents: options?.paths?.intents ?? env.appdataDir.combine('.dequanto/tx-intents.json').toString(),
            receipts:  options?.paths?.receipts ?? env.appdataDir.combine('.dequanto/tx-receipts.json').toString(),
        });
    }

    /**
     * Sets the intent and receipt file paths.
     * Call before submitting transactions. Existing files are not migrated,
     * and pending transactions continue watching their original receipt path.
     */
    public setPaths (paths: {
        intents: string
        receipts: string
    }) {
        $require.notEmpty(paths.intents, `IntentsPath`);
        $require.notEmpty(paths.receipts, `ReceiptsPath`);
        this.storeIntents = this.createStore<TIntent>(paths.intents);
        this.storeReceipts = this.createStore<IIntentResult>(paths.receipts);
    }


    /**
     * Registers a callback for newly persisted intents and returns an unsubscribe function.
     * Async callbacks run independently of receipt monitoring; failures are logged.
     */
    onIntentCreated(handler: (intent: TIntent) => void | Promise<void>): () => void {
        const listener = async (intent: TIntent) => {
            try {
                await handler(intent);
            } catch (error) {
                $logger.error(`Intent ${intent.key}: onIntentCreated handler failed`, error);
            }
        };
        this.events.on('intentCreated', listener);
        return () => { this.events.off('intentCreated', listener); };
    }

    async getIntents(): Promise<TIntent[]> {
        this.storeIntents.cleanCache();
        const intents = await this.storeIntents.getAll();
        // Legacy entries have only key, tx and optional abis.
        for (const intent of intents) {
            if ('tx' in intent && intent.type == null) {
                Object.assign(intent, { type: 'tx', parentIntent: null });
                if (intent.tx.from && !intent.account) {
                    intent.account = { type: 'eoa', address: intent.tx.from as TEth.Address };
                }
            }
        }
        return intents;
    }

    async save(tx: TEth.TxLike, abis: TAbiItem[] = [], sender?: TIntentAccount) {
        if (sender) {
            if (!['eoa', 'safe', 'timelock'].includes(sender.type) || (tx.from && tx.from.toLowerCase() !== sender.address.toLowerCase())) {
                throw new Error('Invalid intent sender');
            }
            tx = { ...tx, from: sender.address };
        }
        let id = await $crypto.randomUUID();
        let intent: ITxIntent = {
            type: 'tx',
            parentIntent: null,
            account: tx.from ? { type: sender?.type ?? 'eoa', address: tx.from as TEth.Address } : undefined,
            tx,
            abis: abis.map(abi => FunctionFragment.from(abi).format('full')),
            key: id
        };
        await this.storeIntents.upsert(intent);
        this.events.emit('intentCreated', intent);
        return intent;
    }

    /** Replace pending roots with one ordered group, retaining each writer's key. */
    async group(keys: string[]): Promise<IGroupIntent> {
        if (!Array.isArray(keys) || keys.length < 2 || new Set(keys).size !== keys.length) {
            throw new Error('Select at least two distinct intents');
        }
        const key = await $crypto.randomUUID();
        const pending = await this.getIntents();
        const intents = keys.map(id => {
            const item = pending.find(x => x.key === id);
            if (!item || item.type === 'group' || item.parentIntent || item.submission || !item.tx.from || item.tx.chainId == null) {
                throw new Error(`Cannot group intent: ${id}`);
            }
            return {
                ...item,
                type: 'tx' as const,
                parentIntent: key,
                account: item.account ?? { type: 'eoa' as const, address: item.tx.from as TEth.Address }
            };
        });
        const { account, tx } = intents[0];
        for (const child of intents) {
            if (BigInt(child.tx.chainId!) !== BigInt(tx.chainId!) || child.account.type !== account.type
                || child.account.address.toLowerCase() !== account.address.toLowerCase()
                || child.tx.from!.toLowerCase() !== account.address.toLowerCase()) {
                throw new Error('Grouped intents require the same chain and sender');
            }
        }
        const group: IGroupIntent = { key, type: 'group', account, intents };
        await this.storeIntents.saveAll([...pending.filter(x => !keys.includes(x.key)), group]);
        this.events.emit('intentCreated', group);
        return group;
    }

    async remove(id: string) {
        await this.storeIntents.remove(id);
    }

    async removeAll() {
        await this.storeIntents.delete();
    }

    /**
     * Persists the submitted transaction's receipt or hash before removing its intent
     * from the submission queue. A hash alone does not mean the transaction is mined;
     * `process` continues polling for its receipt. Only supply a hash after submission.
     */
    async finalizeIntent(intent: IIntentResult) {
        $require.notNull(intent.receipt ?? intent.transactionHash, `Tx receipt or transactionHash is expected`);
        $require.notEmpty(intent.key, 'IntentKeyUndefined');
        const pending = (await this.getIntents()).find(x => x.key === intent.key);
        this.storeReceipts.cleanCache();
        if (pending?.type === 'group') {
            if (!intent.receipt) {
                throw new Error('Group execution requires a receipt');
            }
            await this.storeReceipts.upsertMany([pending, ...pending.intents].map(({ key }) => ({ ...intent, key })));
        } else {
            await this.storeReceipts.upsert(intent);
        }
        await this.storeIntents.remove(intent.key);
    }

    /** Tx Agent */
    supports(account: TAccount): boolean {
        if (account == null || typeof account === 'string') {
            return false;
        }
        return account.type === 'intent';
    }
    async process(sender: EoAccount, account: TEth.IAccount, outerWriter: TxWriter): Promise<ITxWriterEmitter> {
        $require.notNull(account.address, 'Intent account address is required');
        let tx = outerWriter.builder.getTxData(outerWriter.client);
        tx.from = account.address;

        let path = this.storeReceipts.options.path;

        let writer = new IntentTxWriter(
            sender, account, outerWriter
        );

        const abis: TAbiItem[] = [];
        for (let current = outerWriter; current != null; current = current.parentWriter) {
            const abi = current.builder.getABI();
            if (abi != null) {
                abis.push(abi);
            }
        }
        let saved = await this.save(tx, abis);
        // The watcher reads the current contents too, so a fast handler is not missed.
        setTimeout(async () => {
            const { error } = await $promise.caught(async () => {
                const receipt = await $file.waitForObject<IIntentResult[], TEth.TxReceipt>(path, async arr => {
                    const intent = arr.find(x => x.key === saved.key);
                    if (intent?.receipt != null) {
                        return intent.receipt;
                    }
                    if (intent?.transactionHash != null) {
                        writer.sent(intent.transactionHash);
                        return outerWriter.client.getTransactionReceipt(intent.transactionHash);
                    }
                    return null;
                });
                writer.process(receipt);
            });
            if (error != null) {
                writer.onSent.reject(error);
                writer.onCompleted.reject(error);
            }
        }, 100);

        return writer;
    }

}



class IntentTxWriter extends class_EventEmitter<ITxWriterEvents> implements ITxWriterEmitter {

    onSent = new class_Dfr<string | TEth.Hex>()
    onCompleted = new class_Dfr<TEth.TxReceipt>()
    receipt: TEth.TxReceipt
    tx: ITxWriterTransaction
    private transactionHash: TEth.Hex;

    constructor(
        public sender: TEth.EoAccount,
        public account: TEth.IAccount,
        public outerWriter: TxWriter,
    ) {
        super();
    }

    sent(hash: TEth.Hex) {
        if (this.transactionHash === hash) return;
        this.transactionHash = hash;
        this.onSent.resolve(hash);
        this.emit('transactionHash', hash);
    }

    process(receipt: TEth.TxReceipt) {
        if (this.receipt != null) {
            return this;
        }
        // JSON handlers may use decimal strings or RPC hex quantities.
        receipt = { ...receipt };
        for (const key of ['transactionIndex', 'gasUsed', 'cumulativeGasUsed', 'effectiveGasPrice'] as const) {
            if (receipt[key] != null) receipt[key] = BigInt(receipt[key]);
        }
        receipt.status = Number(receipt.status) as 0 | 1;
        receipt.blockNumber = Number(receipt.blockNumber);
        this.receipt = receipt;

        let tx = {
            timestamp: $date.toUnixTimestamp(),
            confirmations: 1,
            hash: receipt.transactionHash,
            receipt: receipt,
            error: null,
            knownLogs: null,
        } as ITxWriterTransaction;

        this.tx = tx;
        this.sent(receipt.transactionHash);
        this.emit('receipt', receipt);
        this.onCompleted.resolve(receipt);
        return this;

    }
}
