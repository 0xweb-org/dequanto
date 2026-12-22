import di from 'a-di';
import alot from 'alot';
import { class_Dfr } from 'atma-utils';
import type { TAbiItem } from 'dequanto/types/TAbi';
import type { TLogsRangeProgress, Web3Client } from 'dequanto/clients/Web3Client';
import { EthWeb3Client } from 'dequanto/clients/EthWeb3Client';
import { BlockDateResolver } from 'dequanto/blocks/BlockDateResolver';
import { TAddress } from 'dequanto/models/TAddress';
import { $is } from 'dequanto/utils/$is';
import { $logger } from 'dequanto/utils/$logger';
import { $abiParser } from '../utils/$abiParser';
import { $block } from 'dequanto/utils/$block';
import { $abiUtils } from 'dequanto/utils/$abiUtils';
import { ContractCreationResolver } from './ContractCreationResolver';
import { BlockchainExplorerFactory } from 'dequanto/explorer/BlockchainExplorerFactory';
import { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem';
import { $contract } from 'dequanto/utils/$contract';
import { $require } from 'dequanto/utils/$require';
import { $array } from 'dequanto/utils/$array';
import { RpcTypes } from 'dequanto/rpc/Rpc';
import { TEth } from 'dequanto/models/TEth';
import { RpcContract, TRpcContractCall } from 'dequanto/rpc/RpcContract';
import { WClient } from 'dequanto/clients/ClientPool';
import { $traces } from 'dequanto/utils/$traces';
import { $abiProvider } from 'dequanto/utils/$abiProvider';
import { $date } from 'dequanto/utils/$date';


export interface ContractTimelinePoint<TResult = any> {
    block: { number: number | null, timestamp: number | null }
    value: TResult | null;
    error: {
        message: string;
        code?: string | number;
    } | null;
}

export interface IContractReader {
    forBlock (mix: number | Date | undefined): IContractReader
    forBlockNumber (blockNumber: number | undefined): IContractReader
    forBlockAt (date: Date | undefined): IContractReader
    readAsync<T = any>(address: string, methodAbi: string | TAbiItem, ...params: any[]): Promise<T>
    readTimelineAsync: ContractReader['readTimelineAsync']

}
export class ContractReader implements IContractReader {
    private blockNumberTask: Promise<number>;
    private options: TRpcContractCall = {};

    constructor(public client: Web3Client = di.resolve(EthWeb3Client), private ctx?: {
        name?: string
        color?: boolean
    }) {

    }
    forBlock (mix: number | Date | undefined) {
        if (mix == null) {
            return this
        }
        if (typeof mix === 'number') {
            return this.forBlockNumber(mix);
        }
        return this.forBlockAt(mix);
    }
    forBlockNumber (blockNumber: number | undefined): IContractReader {
        this.blockNumberTask = blockNumber == null
            ? null
            : Promise.resolve(blockNumber);
        return this;
    }
    forBlockAt (date: Date | undefined): IContractReader {
        if (date != null) {
            let resolver = new BlockDateResolver(this.client);
            this.blockNumberTask = resolver.getBlockNumberFor(date);
        } else {
            this.blockNumberTask = null;
        }
        return this;
    }
    withAddress (address: TAddress): IContractReader {
        this.options.from = address;
        return this;
    }

    async getStorageAt(address: TAddress, position: TEth.Hex | number | bigint) {
        let blockNumber: number = void 0;
        if (this.blockNumberTask != null) {
            blockNumber = await this.blockNumberTask;
        }
        return this.client.getStorageAt(address, position, blockNumber);
    }

    async readAsync <TResult = any> (address: TEth.Address, methodAbi: string | TAbiItem, ...params: any[]) {
        let blockNumber: number = void 0;
        if (this.blockNumberTask != null) {
            blockNumber = await this.blockNumberTask;
        }

        let abi: TAbiItem;
        if (typeof methodAbi === 'string') {
            abi = $abiParser.parseMethod(methodAbi);
        } else {
            abi = methodAbi;
        }

        let method = abi.name;
        let abiArr = [ abi ];
        try {
            let result = await this.client.readContract({
                address,
                abi: abiArr,
                method: method,
                params: params,
                blockNumber: blockNumber,

                from: this.options.from,
                //options: this.options
            });
            if (result == null) {
                throw new Error(`Function call returned undefined`);
            }
            return result as TResult;
        } catch (error) {
            let args = params.map((x, i) => `[${i}] ${x}`).join('\n');

            let tracesF = '';
            try {
                let { client } = this;
                let { tx: txData } = await RpcContract.createCalldata({
                    address,
                    abi: abiArr,
                    method: method,
                    params: params,
                    blockNumber: blockNumber,
                    from: this.options.from,
                });
                let traces = await client.debug.traceCall(txData);
                let output = await $traces.format({
                    tx: txData,
                    traces,
                    color: this.ctx?.color ?? false,
                    shortAddress: false,
                    async getABI(address) {
                        return $abiProvider.getAbi(address, client.network);
                    }
                });
                tracesF = `\nTraces: \n` + output;
            } catch (error) {
                // ignore
            }

            let err = new Error(`Read ${this.ctx?.name ?? ''} ${address}.${method}(${args}) failed with ${error.message}${tracesF}`);
            err.stack = error.stack;
            throw err;
        }
    }

    /**
     * Reads historical function values over an inclusive block range. Numeric intervals
     * are seconds; strings are timespans (e.g. "1h"). Spacing uses blockTimeAvg in
     * milliseconds, rounded to at least one block. Both endpoints are included once.
     * Timestamp bounds are Unix seconds and override their corresponding block bounds.
     * They use BlockDateResolver's approximate date lookup. A starting block or timestamp
     * is required; the end defaults to the latest block when neither end bound is given.
     * Ranges requiring more than 240 entries are rejected before batches are submitted.
     * Timestamps are sampled and interpolated for analytics; values are actual calls
     * at each selected block. Individual RPC failures yield null values and errors;
     * transport, decoding and timestamp-loading failures reject the operation.
     */
    async readTimelineAsync <TResult = any> (req: {
        address: TEth.Address
        from?: TEth.Address
        methodAbi: string | TAbiItem
        params: any[]
        filter: {
            // Block number
            fromBlock?: number
            // Block number (or latest)
            toBlock?: number
            /** Unix seconds; overrides fromBlock. */
            fromTimestamp?: number
            /** Unix seconds; overrides toBlock. */
            toTimestamp?: number
            // seconds or timespan string
            interval: number | string
            /** Positive integer; 1 loads exact timestamps. Defaults to automatic sampling. */
            timestampSampleEvery?: number
        }
    }): Promise<ContractTimelinePoint<TResult>[]> {
        const client = this.client;
        let abi: TAbiItem;
        if (typeof req.methodAbi === 'string') {
            abi = $abiParser.parseMethod(req.methodAbi);
        } else {
            abi = req.methodAbi;
        }
        const blockDateResolver = new BlockDateResolver(client);
        const filter = req.filter;
        for (const timestamp of [filter.fromTimestamp, filter.toTimestamp]) {
            if (timestamp != null && (!Number.isFinite(timestamp) || timestamp < 0
                || !Number.isFinite($date.fromUnixTimestamp(timestamp).getTime()))) {
                throw new Error('Timeline timestamps must be nonnegative finite Unix seconds within the Date range');
            }
        }
        if (filter.fromTimestamp != null && filter.toTimestamp != null && filter.fromTimestamp > filter.toTimestamp) {
            throw new Error('Timeline requires fromTimestamp <= toTimestamp');
        }
        if (filter.timestampSampleEvery != null && (!Number.isSafeInteger(filter.timestampSampleEvery) || filter.timestampSampleEvery < 1)) {
            throw new Error('timestampSampleEvery must be a positive safe integer');
        }
        if (filter.fromBlock == null && filter.fromTimestamp == null) {
            throw new Error('Timeline requires filter.fromBlock or filter.fromTimestamp');
        }
        const from = filter.fromTimestamp != null
            ? await blockDateResolver.getBlockNumberFor($date.fromUnixTimestamp(filter.fromTimestamp))
            : filter.fromBlock;
        const to = filter.toTimestamp != null
            ? await blockDateResolver.getBlockNumberFor($date.fromUnixTimestamp(filter.toTimestamp))
            : filter.toBlock ?? await client.getBlockNumberCached();
        if (!Number.isSafeInteger(from) || from < 0 || !Number.isSafeInteger(to) || to < from) {
            throw new Error('Timeline requires nonnegative safe integer blocks with fromBlock <= toBlock');
        }
        const intervalSec = typeof filter.interval === 'number'
            ? filter.interval
            : $date.parseTimespan(filter.interval as string, { get: 's' });

        if (!Number.isFinite(intervalSec) || intervalSec <= 0) {
            throw new Error('Timeline interval must be a positive finite duration');
        }
        if (!Number.isFinite(client.blockTimeAvg) || client.blockTimeAvg <= 0) {
            throw new Error('blockTimeAvg must be a positive finite duration in milliseconds');
        }
        const stepBlocks = Math.max(1, Math.min(Number.MAX_SAFE_INTEGER, Math.round(intervalSec / (client.blockTimeAvg / 1_000))));
        const entryCount = Math.ceil((to - from) / stepBlocks) + 1;
        const MAX_ENTRIES = 240;
        if (entryCount > MAX_ENTRIES) {
            throw new Error(`Timeline requires ${entryCount} entries; maximum is ${MAX_ENTRIES}. Increase interval or narrow the block range.`);
        }
        const timeline: (ContractReaderUtils.IContractReadParams & { blockNumber: number })[] = [];
        let cursor = from;
        while (cursor < to) {
            timeline.push({
                address: req.address,
                abi,
                params: req.params,
                blockNumber: cursor,
                from: req.from ?? this.options.from,
            });
            cursor += stepBlocks;
        }
        timeline.push({
            address: req.address,
            abi,
            params: req.params,
            blockNumber: to,
            from: req.from ?? this.options.from,
        });
        const [ values, blocks ] = await Promise.all([
            this.executeBatch(timeline, { allowErrors: true }),
            blockDateResolver.getTimestamps(timeline.map(x => x.blockNumber), {
                sampleEvery: filter.timestampSampleEvery ?? Math.max(Math.floor(timeline.length / 10), 1)
            })
        ]);
        return values.map((value, i) => {
            // RPC batch failures carry an Error and the originating request. A
            // decoded Solidity struct may legitimately have a field named error.
            if (value != null && typeof value === 'object' && 'error' in value
                && value.error instanceof Error && 'request' in value && value.request != null) {
                const code = 'code' in value.error ? value.error.code : null;
                return {
                    value: null,
                    block: blocks[i],
                    error: {
                        message: value.error.message,
                        ...(typeof code === 'number' || typeof code === 'string' ? { code } : {}),
                    },
                };
            }
            return {
                value: value as TResult,
                block: blocks[i],
                error: null,
            }
        });
    }

    public async executeBatch <T extends readonly unknown[] | ContractReaderUtils.IContractReadParams[]>(requestArr: T, opts?: {
        allowErrors?: boolean
    }): Promise<
        { -readonly [P in keyof T]: ContractReaderUtils.TIContractReadParamsInferred<T[P]>; }
    > {

        // All inputs should be deferred requests.
        let requests = await alot(requestArr as any[])
            .mapAsync(async x => await x)
            .toArrayAsync() as ContractReaderUtils.IContractReadParams[];

        let invalid = requests.find(x => $is.Address(x.address) === false);
        if (invalid != null) {
            $logger.error('Invalid object', invalid);
            throw new Error(`Invalid deferred request at position ${ requests.indexOf(invalid) }`);
        }

        let inputs = await alot(requests).mapAsync(async req => {
            return {
                address: req.address,
                abi: req.abi,
                params: req.params,
                blockNumber: req.blockNumber,
                from: req.from ?? req.options?.from,
                options: req.options,
            } as ContractReaderUtils.IContractReadParams;
        }).toArrayAsync();

        let results = await ContractReaderUtils.readAsyncBatch(this.client, inputs, opts);
        return results as any;
    }

    async getLogsParsed (...args: Parameters<ContractReader['getLogsFilter']>): Promise<ITxLogItem[]> {
        let filters = await this.getLogsFilter(...args);
        let logs = await this.getLogs(filters);
        let [ abi ] = args;
        return logs.map(log => $contract.parseLogWithAbi(log, abi));
    }

    async getLogs (filters: RpcTypes.Filter, options?: {
        streamed?: boolean
        blockRangeLimits?: WClient['blockRangeLimits']
        onProgress? (info: TLogsRangeProgress<TEth.Log>)
    }) {
        return this.client.getPastLogs(filters, options);
    }

    async getLogsFilter(abi: TAbiItem | string | '*' | TAbiItem[], options: {
        /** Can be UNDEFINED; then the logs will be searched globally. */
        address?: TAddress | TAddress[]
        /**
         * "deployment": get the contract deployment date to skip many blocks when paginating logs.
         */
        fromBlock?: number | Date | 'deployment'
        toBlock?: number | Date
        params?: { [key: string]: any } | any[]

    }): Promise<RpcTypes.Filter> {

        if (Array.isArray(abi) && abi.length === 1) {
            return this.getLogsFilter(abi[0], options);
        }

        let filters: Partial<RpcTypes.Filter> = {
            address: options.address,
        };

        if (options.fromBlock != null) {
            if (options.fromBlock === 'deployment') {
                if ($is.Array(options.address)) {
                    throw new Error('Cannot use "deployment" with multiple addresses');
                }
                $require.Address(options.address, `No contract address was provided, but "fromBlock" is "deployment"`)
                try {
                    let explorer = BlockchainExplorerFactory.get(this.client.platform);
                    let dateResolver = new ContractCreationResolver(this.client, explorer);
                    let info = await dateResolver.getInfo(options.address);
                    filters.fromBlock = info.block - 1;
                } catch (error) {
                    // Skip any explorer errors and search from block 0.
                }
            } else {
                filters.fromBlock = await $block.ensureNumber(options.fromBlock, this.client);
            }
        }
        if (options.toBlock != null) {
            filters.toBlock = await $block.ensureNumber(options.toBlock, this.client);
        }

        if (typeof abi === 'string' && abi === '*') {
            filters.topics = [];
        } else {
            if (typeof abi === 'string') {
                abi = $abiParser.parseMethod(abi);
            }
            if (Array.isArray(abi) === false) {
                let topic = $abiUtils.getTopicSignature(abi);
                let topics = [ topic ];
                if (options.params != null) {
                    alot(abi.inputs)
                        .filter(x => x.indexed)
                        .forEach((arg, i) => {
                            let param = Array.isArray(options.params)
                                ? options.params[i]
                                : options.params?.[arg.name];
                            if (param == null) {
                                topics.push(undefined);
                                return;
                            }
                            topics.push(param);
                        })
                        .toArray();

                    topics = $array.trimEnd(topics);
                }
                filters.topics = topics;
            } else {
                // Array: query multiple events.
                let topics = [
                    abi.map($abiUtils.getTopicSignature)
                ];
                if (options.params != null) {
                    let abiInputsArr = abi.map(x => x.inputs.filter(i => i.indexed));

                    let paramsArr = Array.isArray(options.params) === false
                        ? [options.params]
                        : options.params;

                    let inputsMax = alot(abiInputsArr).max(x => x.length);
                    $require.gt(inputsMax, 0, `The ABI ${abi[0].name} has no indexed arguments.`);

                    for (let i = 0; i < inputsMax; i++) {
                        let options = [];
                        for (let j = 0; j < abiInputsArr.length; j++) {
                            let inputAbi = abiInputsArr[j]?.[i];
                            let params = paramsArr[j];
                            if (inputAbi == null || params == null) {
                                continue;
                            }
                            let inputParam = Array.isArray(params)
                                ? params[i]
                                : params?.[inputAbi.name];

                            if (inputParam) {
                                options.push(inputParam);
                            }
                        }
                        topics.push(
                            options.length === 0 ? null : options
                        );
                    }
                    topics = $array.trimEnd(topics);
                }
                filters.topics = topics;
            }
        }

        return filters as RpcTypes.Filter;
    }

    static async read <TResult = any> (client: Web3Client, address: TAddress, methodAbi: string, ...params){
        let reader = new ContractReader(client);
        return reader.readAsync<TResult>(address, methodAbi, ...params);
    }
}

export namespace ContractReaderUtils {


    export class DeferredRequest<T = any> {

        public promise: class_Dfr<T> & {
            request: DeferredRequest
        }

        constructor (
            public request: {
                address: TAddress,
                abi: string | TAbiItem,
                params: any[],
                blockNumber?: Date | number,
                options?: {
                    from?: TAddress
                },
            }
        ) {

            this.promise = Object.assign(new class_Dfr(), {
                request: this
            });
        }
    }


    export interface IContractReadParams<TOutput = any> {
        address: TAddress,
        from?: TAddress
        abi: string | TAbiItem
        params?: any[]

        blockNumber?: number | Date
        options?: {
            from?: TAddress
        }
    }

    export type TIContractReadParamsInferred<T> = T extends IContractReadParams<infer P> ? P : never;
    export type TIContractReadParamsInferredMany<T extends IContractReadParams[]> = {
        [P in keyof T]: T[P] extends IContractReadParams<infer P>  ? P : never
    }

    ;

    export async function readAsyncBatch(client: Web3Client, requests: (IContractReadParams | null)[], options?: {
        allowErrors?: boolean
    }) {
        return await client.readContractBatch(requests, options);
    }
}
