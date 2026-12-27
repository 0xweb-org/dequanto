import alot from 'alot'
import { TAddress } from 'dequanto/models/TAddress'
import { IEventsIndexerStore, TEventsIndexerItem } from './interfaces'
import { TAbiInput, TAbiItem } from 'dequanto/types/TAbi'
import { ContractBase } from 'dequanto/contracts/ContractBase'
import { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem'
import { JsonArrayMultiStore, IStorageStreamOptions } from 'dequanto/json/JsonArrayMultiStore'
import { FsEventsStoreUtils } from './FsEventsStoreUtils'
import { JsonArrayStore } from 'dequanto/json/JsonArrayStore'
import { File } from 'atma-io'
import { EventAbiIndex } from '../EventAbiIndex'


export class FsEventsIndexerStore <T extends ContractBase> implements IEventsIndexerStore {
    private store: JsonArrayMultiStore<ITxLogItem<any>>

    /** @deprecated For migration only */
    private storeV0: JsonArrayStore<ITxLogItem<any>>
    private range: number;
    private abi: EventAbiIndex;


    constructor(public contract: T, public options: {
        // Load events from a contract deployed to multiple addresses
        addresses?: TAddress[]
        name?: string
        initialBlockNumber?: number
        fs?: {
            /** Base directory when the path is calculated from chain, name, and addresses */
            directory?: string

            /** Relative final directory path to use as is for store files */
            path?: string

            /** Explicit partition width for new stores. Overrides rangeSeconds. */
            blocksPerFile?: number
            /** Default ten minutes. Existing files retain their original width. */
            rangeSeconds?: number
            /** Average block duration in milliseconds. */
            blockTimeAvg?: number

            // Use a single file. Deprecated, used for migration only
            singleFile?: boolean
        }
    }) {
        let client = contract.client;
        const blockTimeAvg = options.fs?.blockTimeAvg ?? client.blockTimeAvg ?? client.options?.blockTimeAvg;
        const seconds = options.fs?.rangeSeconds ?? 600;
        this.range = options.fs?.blocksPerFile ?? Math.max(1, Math.floor(seconds * 1_000 / blockTimeAvg));
        this.abi = new EventAbiIndex(this.contract.abi);

        let path = FsEventsStoreUtils.getDirectory(contract, {
            name: options.name,
            addresses: options.addresses,
            path: options.fs?.path,
            directory: options.fs?.directory,
        });

        this.store = new JsonArrayMultiStore<ITxLogItem<any>>({
            path: path,
            key: (x: TEventsIndexerItem) => x.filterKey == null ? x.id : `${x.id}:${x.filterKey}`,
            map: x => this.map(x),
            serialize: x => this.serialize(x),
            groupKey: x => x.blockNumber,
            compare: (a, b) => a.blockNumber - b.blockNumber || a.logIndex - b.logIndex,
            groupSize: this.range
        });

        this.storeV0 = new JsonArrayStore<ITxLogItem<any>>({
            path: path.replace(/\/$/, '.json'),
            key: x => x.id,
            map: x => this.map(x),
            serialize: x => this.serialize(x),
        });
    }
    async upsertMany(logs: ITxLogItem<any, string>[]): Promise<ITxLogItem<any, string>[]> {
        return await this.store.upsertMany(logs);
    }
    async removeMany(logs: ITxLogItem<any, string>[]): Promise<any> {
        return await this.store.removeMany(logs);
    }

    async fetch(filter?: {
        fromBlock?: number
        toBlock?: number
    }): Promise<ITxLogItem<any, string>[]> {
        return await this.store.fetch({
            groupKey: {
                from: filter?.fromBlock,
                to: filter?.toBlock
            }
        });
    }

    fetchStream(options?: IStorageStreamOptions & { fromBlock?: number, toBlock?: number }) {
        return this.store.fetchStream({
            groupKey: { from: options?.fromBlock, to: options?.toBlock }
        }, options);
    }

    async merge (store: IEventsIndexerStore) {
        let arr = await store.fetch();
        await this.upsertMany(arr);
    }

    /** @deprecated For migration only */
    async ensureMigrated () {
        let arr = await this.storeV0.getAll();
        if (arr.length > 0) {
            await this.upsertMany(arr);
            await File.removeAsync(this.storeV0.options.path);
        }
    }

    private map (x): ITxLogItem<any> {
        if (x.event === '<unknown>') {
            return x;
        }

        let blockNumber = Math.floor(x.id / 100000);
        let logIndex = x.id % 100000;
        let topic0 = x.topic0?.toLowerCase() ?? this.abi.uniqueTopic(x.event);
        let abi = this.abi.byTopic.get(topic0);
        if (abi == null) {
            // An old name-only row cannot be decoded safely after an overload is added.
            return { ...x, blockNumber, logIndex };
        }
        x.params = EventAbiInputs.deserialize(x.params, abi);
        return {
            ...x,
            topic0,
            blockNumber,
            logIndex,
            arguments: (abi.inputs ?? []).map(input => ({
                name: input.name,
                value: x.params[input.name],
                indexed: input.indexed === true,
            }))
        };
    }
    private serialize (x: ITxLogItem<any>) {
        if (x.event === '<unknown>') {
            return x;
        }
        return {
            ...x,
            // Remove redundant data
            arguments: void 0,
            blockNumber: void 0,
            logIndex: void 0,
        };
    }

}




namespace EventAbiInputs {
    // Mainly converts BigInt from JSON

    export function deserialize (params: Record<string, any>, abi: TAbiItem): Record<string, any> {
        let inputs = alot(abi.inputs).toDictionary(x => x.name, x => x);
        for (let key in params) {
            let abiInput = inputs[key];
            if (abiInput) {
                params[key] = deserializeValue(params[key], abiInput);
            }
        }
        return params;
    }

    function deserializeValue (value: any, abiInput: TAbiInput): any {
        if (value == null || abiInput == null) {
            return value;
        }
        if (typeof value === 'string' && abiInput.type.startsWith('uint')) {
            return BigInt(value);
        }

        let arrayRgx = /\[\d*\]$/;
        let isArrayType = arrayRgx.test(abiInput.type);
        if (isArrayType && Array.isArray(value)) {
            let type = abiInput.type.replace(arrayRgx, '');
            let abiItem = { ...abiInput, type };
            return value.map(x => deserializeValue(x, abiItem));
        }

        if (abiInput.type === 'tuple' && abiInput.components != null && typeof value === 'object') {
            let result = {};
            let abiComponents = alot(abiInput.components).toDictionary(x => x.name, x => x);
            for (let key in value) {
                let abiItem = abiComponents[key];
                result[key] = deserializeValue(value[key], abiItem);
            }
            return result;
        }
        return value;
    }
}
