import di from 'a-di';
import memd from 'memd';

import type { TAbiItem } from 'dequanto/types/TAbi';
import type { TPlatform } from 'dequanto/models/TPlatform';

import type { IWeb3Client, IWeb3ClientOptions } from './interfaces/IWeb3Client';

import { ClientPool, IRpcConfig, IPoolWeb3Request, WClient } from './ClientPool';
import { BlockDateResolver } from 'dequanto/blocks/BlockDateResolver';
import { $number } from 'dequanto/utils/$number';

import { $logger } from 'dequanto/utils/$logger';
import { ClientEventsStream } from './ClientEventsStream';
import { $abiUtils } from 'dequanto/utils/$abiUtils';
import { ClientDebugMethods } from './debug/ClientDebugMethods';
import { $require } from 'dequanto/utils/$require';
import { $is } from 'dequanto/utils/$is';
import { $hex } from 'dequanto/utils/$hex';

import { $bigint } from 'dequanto/utils/$bigint';

import { RpcContract, TRpcContractCall } from 'dequanto/rpc/RpcContract';
import { RpcLogFilterOptions, RpcSubscription, RpcSubscriptionOptions } from 'dequanto/rpc/RpcSubscription';
import { TEth } from 'dequanto/models/TEth';

import { PromiseEvent } from 'dequanto/class/PromiseEvent';
import { Rpc, RpcTypes } from 'dequanto/rpc/Rpc';
import { TRpc } from 'dequanto/rpc/RpcBase';
import { $sig } from 'dequanto/utils/$sig';
import { DataLike } from 'dequanto/utils/types';
import { ErrorCode } from './ClientPoolStats';
import { $date } from 'dequanto/utils/$date';
import { WalletClient } from './WalletClient';
import alot from 'alot';
import { $abiParser } from 'dequanto/utils/$abiParser';

export abstract class Web3Client implements IWeb3Client {

    public TIMEOUT = 3 * 60 * 1000;

    abstract platform: TPlatform;
    abstract chainId: number;
    abstract chainToken: string;
    abstract defaultGasLimit: number;


    // The Hardhat network can be launched in forking mode
    forked?: {
        platform: TPlatform;
        block?: number;
    }

    defaultTxType: 0 | 1 | 2 = 2;
    defaultGasPriceRatio = 1.4;
    minGasPriorityFee = 0.0012345;

    // Block time in ms
    blockTimeAvg = 12_000;

    get network (): TPlatform {
        return this.forked?.platform ?? this.platform;
    }

    public options: IWeb3ClientOptions;
    public pool: ClientPool;
    public debug: ClientDebugMethods;
    public wallet = di.resolve(WalletClient);

    constructor(options: IWeb3ClientOptions)
    constructor(endpoints: IRpcConfig[])
    constructor(mix: IWeb3ClientOptions | IRpcConfig[]) {
        if (Array.isArray(mix)) {
            this.options = { endpoints: mix }
        } else if (mix != null) {
            this.options = mix;
        }

        if (this.options.endpoints == null && this.options.web3 == null) {
            console.dir(this.options, { depth: null });
            throw new Error(`Neither node endpoints nor a web3 instance were provided`);
        }
        this.pool = new ClientPool(this.options);
        this.debug = new ClientDebugMethods(this, this.options.debug);
        if (this.options.defaultTxType != null) {
            this.defaultTxType = this.options.defaultTxType;
        }
        if (this.options.defaultGasPriceRatio != null) {
            this.defaultGasPriceRatio = this.options.defaultGasPriceRatio;
        }
        if (this.options.blockTimeAvg != null) {
            this.blockTimeAvg = this.options.blockTimeAvg;
        }
    }

    async request<TResult = any>(req: TRpc.IRpcAction): Promise<TResult> {
        return this.with (async wClient => {
            return wClient.rpc.request<TResult>(req);
        });
    }

    // Low-level batch for raw RPC calls.
    // For contract batch calls, use batchContractCalls to decode the responses.
    async batch(requests: TRpc.IRpcAction[], options?: {
        allowErrors?: boolean
    }): Promise<any[]> {
        return this.with (async web3 => {
            return web3.callBatched(requests, options);
        });
    }

    // Submit contract calls in a batch and decode the responses.
    async batchContractCalls(requests: TRpcContractCall[] | Promise<TRpcContractCall>[], options?: {
        allowErrors?: boolean
    }) {
        let reader = new RpcContract(this);

        let requestsArrRaw = await Promise.all(requests);
        let requestsArr = await alot(requestsArrRaw).mapAsync(async request => {
            if (request == null) {
                return null;
            }
            let abi = typeof request.abi === 'string'
                ? [ $abiParser.parseMethod(request.abi) ]
                : (Array.isArray(request.abi) ? request.abi : [ request.abi ])

            let blockNumber = request.blockNumber;
            if (blockNumber instanceof Date) {
                let resolver = di.resolve(BlockDateResolver, this);
                blockNumber = await resolver.getBlockNumberFor(blockNumber);
            }
            let method = request.method;
            if (method == null) {
                $require.eq(abi.length, 1, `No function method is provided, the single ABI item expected`);
                method = abi[0].name;
            }
            return {
                ...request,
                abi: abi,
                method: method,
                blockNumber: blockNumber,
                options: options
            } as TRpcContractCall;
        }).toArrayAsync();

        // Skip NULL request: mirror later as the NULL result
        let mapped = [];
        let rpcRequestsNotEmpty = [];
        for (let i = 0; i < requestsArr.length; i++) {
            if (requestsArr[i] == null) {
                continue;
            }
            let idx = rpcRequestsNotEmpty.push(requestsArr[i]) - 1;
            mapped[i] = idx;
        }

        let outputs = await reader.batch(rpcRequestsNotEmpty, options);
        return requestsArr.map((_, i) => {
            return outputs[mapped[i]] ?? null;
        });
    }

    getEventStream(address: TEth.Address, abi: TAbiItem[], event: string) {
        let eventAbi = abi.find(x => x.type === 'event' && x.name === event);
        if (eventAbi == null) {
            let events = abi.filter(x => x.type === 'event').map(x => x.name).join(', ');
            throw new Error(`Event "${event}" is not present in the ABI. Events: ${events}`);
        }
        let stream = new ClientEventsStream(address, eventAbi);
        this
            .subscribe('logs', {
                address: address,
                topics: [
                    $abiUtils.getMethodHash(eventAbi)
                ]
            })
            .then(subscription => {
                stream.fromSubscription(subscription);
            }, error => {
                stream.error(error);
            });

        return stream;
    }

    with<TResult>(fn: (wClient: WClient) => Promise<TResult>) {
        return this.pool.call(fn);
    }

    async getWeb3(options?: IPoolWeb3Request) {
        throw new Error(`To get web3, initialize the Web3 compatibility class ('compatibility/Web3.ts') instead`)
    }
    async getRpc(options?: IPoolWeb3Request): Promise<Rpc> {
        return await this.pool.getRpc(options);
    }
    async getNodeURL(options?: IPoolWeb3Request) {
        return await this.pool.getNodeURL(options);
    }

    /**
     * Resolves after RPC acknowledgement. Logs are raw RPC payloads, including removed logs.
     * WebSocket reconnect restores filters but does not recover missed logs; consumers must
     * perform historical catch-up. Each call owns a handle on the shared connection.
     * Pass { signal } as the final argument to cancel setup or the live subscription.
     */
    subscribe(type: 'logs', filter: RpcLogFilterOptions, options?: RpcSubscriptionOptions): Promise<RpcSubscription<TEth.Log>>;
    subscribe(type: 'logs', filter: RpcLogFilterOptions, callback?: (error: Error, log: TEth.Log) => void, options?: RpcSubscriptionOptions): Promise<RpcSubscription<TEth.Log>>;
    subscribe(type: 'newHeads' | 'newBlockHeaders', options?: RpcSubscriptionOptions): Promise<RpcSubscription<TEth.Block>>;
    subscribe(type: 'newHeads' | 'newBlockHeaders', callback?: (error: Error, blockHeader: TEth.Block) => void, options?: RpcSubscriptionOptions): Promise<RpcSubscription<TEth.Block>>;
    subscribe(type: 'newPendingTransactions' | 'pendingTransactions', options?: RpcSubscriptionOptions): Promise<RpcSubscription<TEth.Hex>>;
    subscribe(type: 'newPendingTransactions' | 'pendingTransactions', callback?: (error: Error, transactionHash: TEth.Hex) => void, options?: RpcSubscriptionOptions): Promise<RpcSubscription<TEth.Hex>>;
    async subscribe(type, ...params): Promise<RpcSubscription<any>> {
        let callback = params.find(x => typeof x === 'function');
        let options: RpcSubscriptionOptions = params[type === 'logs' ? 1 : 0];
        if (typeof options === 'function' || options == null) {
            options = params[type === 'logs' ? 2 : 1];
        }
        let signal = options?.signal;
        let filter = type === 'logs' ? JSON.parse(JSON.stringify(params[0] ?? {})) : null;
        if (type === 'newBlockHeaders') {
            type = 'newHeads';
        }
        if (type === 'pendingTransactions') {
            type = 'newPendingTransactions';
        }
        return new Promise((resolve, reject) => {
            let subscription: RpcSubscription<any>;
            let offStatus: () => void;
            let aborted = false;
            const onAbort = () => {
                aborted = true;
                signal?.removeEventListener('abort', onAbort);
                offStatus?.();
                // The caller can still await unsubscribe() to observe cleanup failures.
                subscription?.unsubscribe().catch(() => {});
                let error = new Error('Subscription setup was aborted');
                error.name = 'AbortError';
                reject(error);
            };
            if (signal?.aborted) {
                onAbort();
                return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
            (async () => {
                let wClient;
                try {
                    wClient = await this.pool.getWrappedWeb3({ ws: true });
                } catch {
                    throw new Error('No WebSocket endpoint is available for subscriptions');
                }
                if (aborted) {
                    return;
                }
                let connectionError = await wClient.ensureConnected();
                if (connectionError != null) {
                    throw new Error('WebSocket subscription connection failed');
                }
                if (aborted) {
                    return;
                }
                subscription = type === 'logs'
                    ? await wClient.rpc.eth_subscribe(type, filter)
                    : await wClient.rpc.eth_subscribe(type);
                if (aborted) {
                    await subscription.unsubscribe();
                    return;
                }
                offStatus = subscription.onStatus(status => {
                    if (status === 'closed') {
                        signal?.removeEventListener('abort', onAbort);
                    }
                });
                if (callback != null) {
                    subscription.subscribe(value => callback(null, value), error => callback(error));
                }
                resolve(subscription);
            })().catch(error => {
                signal?.removeEventListener('abort', onAbort);
                // Never expose provider URL credentials or provider-supplied error data.
                let safeError = new Error(error.code == null
                    ? (error.message === 'No WebSocket endpoint is available for subscriptions'
                        ? error.message : 'WebSocket subscription setup failed')
                    : (error.code === 1006
                        ? 'WebSocket subscription connection failed or timed out'
                        : 'RPC rejected eth_subscribe (code ' + error.code + ')'));
                Object.assign(safeError, { code: error.code });
                reject(safeError);
            });
        });
    }

    async readContract(req: TRpcContractCall) {
        let reader = new RpcContract(this);
        let result = await reader.request(req)
        return result;
    }

    // Alias for batchContractCalls.
    async readContractBatch(requests: TRpcContractCall[], options?: {
        allowErrors?: boolean
    }) {
        return this.batchContractCalls(requests, options);
    }


    getBalance(address: TEth.Address, blockNumber: DataLike<RpcTypes.BlockNumberOrTagOrHash> = 'latest'): Promise<bigint> {
        return this.pool.call(async web3 => {
            let wei = await web3.rpc.eth_getBalance(address, blockNumber);
            return wei;
        });
    }
    getBalances(addresses: TEth.Address[], blockNumber: DataLike<RpcTypes.BlockNumberOrTagOrHash> = 'latest'): Promise<bigint[]> {
        return this.pool.call(async web3 => {
            let rpc = web3.rpc;
            let requests = addresses.map(address => {
                return rpc.req.eth_getBalance(address, blockNumber);
            });
            return rpc.batch(requests);

        }, { batchRequestCount: addresses.length });
    }
    getTransactionCount(address: TEth.Address, blockNumber: DataLike<RpcTypes.BlockNumberOrTagOrHash> = 'latest') {
        return this.pool.call(wClient => {
            return wClient.rpc.eth_getTransactionCount(address, blockNumber ?? 'latest');
        });
    }
    isSyncing() {
        return this.pool.call(web3 => {
            return web3.rpc.eth_syncing();
        });
    }
    getTransaction(txHash: TEth.Hex, opts?: IPoolWeb3Request): Promise<TEth.Tx> {
        return this.pool.call(web3 => {
            return web3.rpc.eth_getTransactionByHash(txHash);
        }, {
            tryNextOnNull: true,
            ...(opts ?? {})
        });
    }
    getTransactions(txHashes: TEth.Hex[], opts?: IPoolWeb3Request): Promise<TEth.Tx[]> {
        return this.pool.call(async web3 => {
            let rpc = web3.rpc;
            let requests = txHashes.map(hash => {
                return rpc.req.eth_getTransactionByHash(hash);
            });
            return web3.callBatched(requests);
        }, {
            ...(opts ?? {}),
            batchRequestCount: txHashes.length
        });
    }
    getTransactionReceipt(txHash: TEth.Hex): Promise<TEth.TxReceipt> {
        return this.pool.call(web3 => {
            return web3.rpc.eth_getTransactionReceipt(txHash);
        });
    }
    getTransactionReceipts(hashes: TEth.Hex[]): Promise<TEth.TxReceipt[]> {
        return this.pool.call(async web3 => {
            let rpc = web3.rpc;
            let requests = hashes.map(hash => {
                return rpc.req.eth_getTransactionReceipt(hash);
            });
            return web3.callBatched(requests);
        }, { batchRequestCount: hashes.length });
    }
    getTransactionTrace(hash: string) {
        return this.debug.getTransactionOpcodeTrace(hash);
    }
    getBlock(nr: number | "earliest" | "latest" | "pending" | "safe" | "finalized"): Promise<TEth.Block> {
        return this.pool.call(web3 => {
            let mix = typeof nr === 'number' ? $hex.ensure(nr) : nr;
            return web3.rpc.eth_getBlockByNumber(mix, false);
        });
    }
    getBlocks(nrs: number[]): Promise<TEth.Block<TEth.Hex>[]> {
        return this.pool.call(async web3 => {
            let rpc = web3.rpc;
            let requests = nrs.map(nr => {
                return rpc.req.eth_getBlockByNumber($hex.ensure(nr), false);
            });
            return web3.callBatched(requests);
        }, {
            batchRequestCount: nrs.length
        });
    }
    getCode(address: TEth.Address) {
        return this.pool.call(async web3 => {
            let code = await web3.rpc.eth_getCode(address, 'latest');
            if ($hex.isEmpty(code)) {
                return null;
            }
            return code;
        })
    }
    /**
     * Get and extract EIP-7702 Delegator
     */
    async getDelegatedAddress(address: TEth.Address): Promise<TEth.Address> {
        const code = await this.getCode(address);
        // e.g. 0xef010063c0c19a282a1b52b07dd5a65b58948a07dae32b
        if (!$hex.isEmpty(code) && /^0xef0100/i.test(code)) {
            return (`0x` + code.slice(8)) as TEth.Address;
        }
        return null;
    }
    getPendingTransactions() {
        return this.pool.call(web3 => {
            return web3.rpc.eth_pendingTransactions();
        });
    }
    getPoolStatus(): Promise<{ baseFee: bigint, pending: number, queued: number }> {
        return this.pool.call(async web3 => {
            let rpc = web3.rpc;
            if (rpc.fns.txpool_status == null) {
                rpc.extend([{
                    name: 'txpool_content',
                    call: 'txpool_content'
                }, {
                    name: 'txpool_inspect',
                    call: 'txpool_inspect'
                }, {
                    name: 'txpool_status',
                    call: 'txpool_status'
                }]);
            }
            let status = await rpc.fns.txpool_status();
            return {
                baseFee: BigInt(status.baseFee),
                pending: Number(status.pending),
                queued: Number(status.queued),
            }
        });
    }
    getStorageAt(address: TEth.Address, position: number | bigint | TEth.Hex, blockNumber: DataLike<RpcTypes.BlockNumberOrTagOrHash> = 'latest') {
        return this.pool.call(web3 => {
            return web3.rpc.eth_getStorageAt(address, <any>position, blockNumber);
        });
    }
    getStorageAtBatched(address: TEth.Address, slots: (string | number | bigint)[], blockNumber: DataLike<RpcTypes.BlockNumberOrTagOrHash> = 'latest') {
        return this.pool.callBatched({
            async requests(rpc) {
                return slots.map(storageSlot => ({
                    address,
                    ...rpc.req.eth_getStorageAt(address, BigInt(storageSlot), blockNumber)
                }));
            }
        });
    }
    getGasPrice(): Promise<{ price: bigint, base?: bigint, priority?: bigint }> {
        return this.pool.call(async wClient => {
            let price = await wClient.rpc.eth_gasPrice();
            return { price };
        });
    }
    getGasPriorityFee(): Promise<bigint> {
        return this.pool.call(async wClient => {
            let priority = await wClient.rpc.eth_maxPriorityFeePerGas();
            return priority;
        });
    }
    getGasEstimation(from: TEth.Address, tx: TEth.TxLike) {
        let data = $hex.ensure(tx.data ?? tx.input);
        return this.pool.call(async web3 => {
            let txData = {
                from: from,
                to: tx.to,
                data: data,
                value: $hex.ensure(tx.value ?? '0x0'),
                //nonce: $hex.ensure(tx.nonce),
            };
            let rpc = web3.rpc;
            let gasAmount = await rpc.eth_estimateGas(txData);
            return gasAmount;
        })
    }
    async getAccounts(options?: IPoolWeb3Request): Promise<TEth.Address[]> {
        let rpc = await this.getRpc(options);
        return rpc.eth_accounts();
    }
    async getChainId(options?: IPoolWeb3Request): Promise<number> {
        let rpc = await this.getRpc(options);
        return rpc.eth_chainId();
    }

    async switchChain(params: { chainId: number | string }, options: IPoolWeb3Request): Promise<void> {
        let rpc = await this.getRpc(options);
        await rpc.wallet_switchEthereumChain({ chainId: $hex.ensure(params.chainId) });
    }

    sendSignedTransaction(signedTxBuffer: TEth.Hex): PromiseEvent<TEth.TxReceipt> {
        return this.pool.callPromiEvent(wClient => {
            return wClient.sendSignedTransaction(signedTxBuffer);
        }, { preferSafe: true, distinct: true });
    }

    // async signTx(txData: TEth.TxLike, privateKey: TEth.Hex): Promise<string> {
    //     let rpc = await this.getRpc();
    //     let sig = await $sig.signTx( txData, { key: privateKey }, rpc);
    //     let tx = $sig.TxSerializer.serialize(txData, sig);
    //     return tx;
    // }

    async sign(address: TEth.Address, message: string): Promise<TEth.Hex> {
        if (this.wallet.isConnected(address)) {
            return this.wallet.eth_sign(address, message) as Promise<TEth.Hex>;
        }
        return this.pool.call(wClient => {
            return wClient.sign(address, message) as Promise<TEth.Hex>;
        }, {
            wallet: true
        });
    }

    signTypedData(address: TEth.Address, typedData: DataLike<RpcTypes.TypedData>): Promise<TEth.Hex> {
        if (this.wallet.isConnected(address)) {
            return this.wallet.eth_signTypedData_v4(address, typedData);
        }
        return this.pool.call(wClient => {
            return wClient.signTypedData(address, typedData);
        }, {
            wallet: true
        });
    }

    sendTransaction(data: TEth.TxLike): PromiseEvent<TEth.TxReceipt> {
        if (this.wallet.isConnected(data.from)) {
            return this.pool.wrappedPromiEvent <TEth.TxReceipt> (async () => {
                let client = await this.wallet.getClientFor(this.chainId);
                return client.sendTransaction(data);
            });
        }
        return this.pool.callPromiEvent(wClient => {
            return wClient.sendTransaction(data);
        }, {
            preferSafe: true,
            distinct: true,
            wallet: this.platform === 'hardhat' ? void 0 : true
        });
    }

    getBlockNumber() {
        return this.pool.call(wClient => {
            return wClient.rpc.eth_blockNumber();
        });
    }

    call(tx: TEth.TxLike): Promise<any> {
        for (let key in tx) {
            let val = tx[key];
            switch (typeof val) {
                case 'number':
                    tx[key] = $number.toHex(val);
                    break;
                case 'bigint':
                    tx[key] = $bigint.toHex(val);
                    break;
            }
        }
        if (tx.input != null) {
            /** eth_call expects the 'data' property, not 'input' as in Transaction */
            tx.data = tx.input;
            delete tx.input;
        }
        return this.pool.call(async wClient => {
            return await wClient.rpc.eth_call(tx as TEth.Tx, 'latest');
        });
    }

    @memd.deco.memoize({ perInstance: true, maxAge: 30 })
    getBlockNumberCached() {
        return this.pool.call(wClient => {
            return wClient.rpc.eth_blockNumber();
        });
    }

    async getPastLogs(filter: RpcTypes.Filter, options?: {
        /**
         * For large block ranges and huge amounts of logs, streaming should be used. Loaded logs are passed directly to onProgress in batches
         * and do not aggregate to a final logs array to prevent memory issues
         */
        streamed?: boolean
        /**
         * Overrides the default block range limits for all underlying RPC clients. Otherwise, the config will be used or
         * the RPC exception will be parsed
         */
        blockRangeLimits?: WClient['blockRangeLimits']

        /**
         * When loading in batches, the callback will be called with fetched and parsed logs on each iteration
         */
        onProgress? (info: TLogsRangeProgress<TEth.Log>): void
    }): Promise<TEth.Log[]> {

        if (options?.blockRangeLimits?.blocks != null) {
            this.pool.MINIMUM_BLOCK_RANGE = Math.min(this.pool.MINIMUM_BLOCK_RANGE, options.blockRangeLimits.blocks);
        }

        // Ensure numbers, bigints, and bools are in HEX
        filter.topics = filter.topics?.map(mix => {
            if (mix != null && Array.isArray(mix) === false) {
                return $hex.ensure(mix as any)
            }
            return mix;
        });

        // Ensure all topics are 32 bytes
        filter.topics = filter.topics?.map(topic => {
            if (typeof topic === 'string' && topic.startsWith('0x')) {
                return $hex.padBytes(topic, 32);
            }
            return topic;
        });
        let MAX = this.pool.getOptionForFetchableRange(options?.blockRangeLimits);
        let [fromBlock, toBlockExcluded] = await Promise.all([
            Blocks.getBlock(this, filter.fromBlock, 0),
            Blocks.getBlock(this, filter.toBlock, 'latest'),
        ]);

        let toBlock = toBlockExcluded + 1;

        let logs = await RangeWorker.fetchWithLimits(this, filter, {
            maxBlockRange: MAX,
            maxResultCount: null,
        }, {
            fromBlock,
            toBlock
        }, {
            streamed: options?.streamed,
            onProgress: options?.onProgress
        });

        let removedLogs = logs?.filter(x => x.removed === true);
        if (removedLogs?.length > 0) {
            console.error(`Caution: there are ${removedLogs.length} removed logs. @dequanto does not handle them because they are not expected to be present in past logs.`);
        }

        return logs;
    }

    getNodeInfos(options?: {
        timeout?: number
        calls?: ('net_peerCount' | 'eth_blockNumber' | 'eth_syncing' | 'net_version')[]
    }) {
        return this.pool.getNodeInfos(options);
    }
    getNodeStats() {
        return this.pool.getNodeStats();
    }

    static url<T extends Web3Client>(options: IWeb3ClientOptions)
    static url<T extends Web3Client>(endpoints: IRpcConfig[], opts?: Partial<IWeb3ClientOptions>)
    static url<T extends Web3Client>(url: string, opts?: Partial<IWeb3ClientOptions>): T
    static url<T extends Web3Client>(mix: IWeb3ClientOptions | IRpcConfig[] | string, opts?: Partial<IWeb3ClientOptions>): T {
        const Ctor: any = this;
        let options: IWeb3ClientOptions;
        if (typeof mix === 'string') {
            options = { endpoints: [{ url: mix }] }
        } else if (Array.isArray(mix)) {
            options = { endpoints: mix }
        } else {
            options = mix;
        }
        const param = {
            ...options,
            ...(opts ?? {})
        };
        return new Ctor(param);
    }
}

export type TLogsRangeProgress<TLogParsed> = {
    logs: TLogParsed[]

    /** @deprecated Use logs for the current logs buffer */
    paged: TLogParsed[]
    latestBlock: number
    blocks: {
        total: number
        loaded: number
    }
    blocksPerSecond: number
    timeLeftSeconds: number
    completed: boolean
    infos: {
        fetched: number
        cached: number
    }
}

namespace RangeWorker {



    export async function fetchWithLimits(
        client: Web3Client,
        filter: RpcTypes.Filter,
        limits: { maxBlockRange?: number, maxResultCount?: number },
        ranges: { fromBlock: number, toBlock: number },
        options?: {
            streamed?: boolean
            onProgress? (info: TLogsRangeProgress<TEth.Log>)
        }
    ) {
        let { fromBlock, toBlock } = ranges;

        $require.Number(fromBlock, `fromBlock must be a number`);
        $require.Number(toBlock, `toBlock must be a number`);
        if (options?.streamed) {
            $require.Function(options.onProgress, `onProgress must be a function when streaming past logs`);
        }

        let range = toBlock - fromBlock;
        let logs = options?.streamed ? null : [];
        let cursor = fromBlock;
        let perf = {
            start: Date.now(),
            blocks: {
                total: range,
                loaded: 0,
            }
        };
        let nodeStats = Date.now();
        let loadedCount = 0;
        while (cursor < toBlock) {

            let paged = await fetchPaged(client, filter, {
                fromBlock: cursor,
                toBlock: toBlock,
            }, limits);

            if (logs != null) {
                logs.push(...paged.result);
            }

            cursor += paged.range.count;
            loadedCount += paged.result.length;

            perf.blocks.loaded += paged.range.count;
            let now = Date.now();
            let blocksPerSec = perf.blocks.loaded / ((now - perf.start) / 1000);
            let blocksPerSecFormatted = blocksPerSec.toFixed(2);
            let leftSeconds = (toBlock - cursor) / blocksPerSec;
            let leftTimeFormatted = $date.formatTimespan(leftSeconds * 1000);


            let strLatestRange = `Latest range: ${paged.range.count}.`;
            let strBlocksWalked = `Blocks walked: ${perf.blocks.loaded}(${paged.range.fromBlock}-${paged.range.toBlock})/${perf.blocks.total}.`;
            let strBPS = `b/s: ${blocksPerSecFormatted}.`;
            let strEstimated = leftTimeFormatted ? `~${leftTimeFormatted}.` : '';
            let strLoaded = `∑: ${loadedCount}. Current: ${paged.result.length}`;
            $logger.log(`${strBlocksWalked} ${strLatestRange} ${strBPS} ${strEstimated} ${strLoaded}`);

            await options?.onProgress?.({
                logs: logs,
                paged: paged.result as RpcTypes.Log[],
                latestBlock: paged.range.toBlock,
                blocks: perf.blocks,
                blocksPerSecond: Number(blocksPerSecFormatted),
                timeLeftSeconds: leftSeconds,
                completed: cursor >= toBlock,
                infos: { fetched: perf.blocks.loaded, cached: 0 }
            });

            let lastNodeStats = Date.now() - nodeStats;
            if (lastNodeStats > 30 * 1000) {
                nodeStats = Date.now();

                let stats = client.getNodeStats();
                stats.forEach(stat => {
                    $logger.log(`bold<${stat.url}> green<${stat.success}> red<${stat.fail}> cyan<${Math.ceil(stat.ping)}ms>`);
                });
            }
        }
        return logs;

    };


    async function fetchPaged(
        client: Web3Client,
        filter: RpcTypes.Filter,
        range: { fromBlock: number, toBlock: number },
        knownLimits: { maxBlockRange?: number, maxResultCount?: number }
    ): Promise<{
        result: RpcTypes.FilterResults
        range: {
            fromBlock: number
            toBlock: number
            count: number
        }
    }> {

        let currentWClient: WClient;
        let blockRange = range.toBlock - range.fromBlock;
        try {

            let result = await client.pool.call(async (wClient) => {

                currentWClient = wClient;
                blockRange = Math.min(
                    blockRange,
                    currentWClient.blockRangeLimits.blocks ?? Infinity,
                    knownLimits?.maxBlockRange ?? Infinity,
                );

                let fromBlock = range.fromBlock;
                let toBlockExcluded = fromBlock + blockRange - 1;

                let { result, error } = await LogsFetcher.fetch(wClient, fromBlock, toBlockExcluded, blockRange, filter);
                if (error != null) {
                    throw error;
                }
                return result;
            }, {
                blockRangeCount: blockRange,
                method: 'eth_getLogs',
            });
            return {
                result: result.paged,
                range: {
                    fromBlock: result.fromBlock,
                    toBlock: result.toBlockExcluded,
                    count: result.blockRange
                }
            };
        } catch (error) {
            if (error.code === ErrorCode.NO_LIVE_CLIENT || currentWClient == null) {
                throw error;
            }

            /**
             * The query returned more than 10,000 results
             */
            $logger.log(`Range worker request: ${range.fromBlock}-${range.toBlock}. ${error.message.trim()}. Current range: ${ blockRange }`);

            let matchCountLimit = /(?<count>\d+) results/.exec(error.message);
            if (matchCountLimit) {
                let count = Number(matchCountLimit.groups.count);
                let newRange = $require.gt(Math.floor(blockRange * 0.8), 0, `NewRange is 0`);
                currentWClient.updateBlockRangeInfo({
                    blocks: newRange,
                    results: count,
                });
                return fetchPaged(client, filter, range, knownLimits);
            }

            let maxRangeMatch = /\b(?<maxRange>\d{2,})\b/.exec(error.message)?.groups?.maxRange;
            if (maxRangeMatch && knownLimits.maxBlockRange == null) {
                // Handle an unknown range; otherwise, throw
                let rangeLimit = Number(maxRangeMatch);
                let currentRangeLimit = currentWClient.blockRangeLimits.blocks;
                if (currentRangeLimit <= rangeLimit) {
                    rangeLimit = Math.floor(currentRangeLimit * .9);
                }

                currentWClient.updateBlockRangeInfo({ blocks: rangeLimit });
                return fetchPaged(client, filter, range, knownLimits);
            }
            if (/\b(range|limit)\b/.test(error.message)) {
                // Generic "block range is too wide" or "limit exceeded" error
                let newRange = $require.gt(Math.floor(blockRange * 0.8), 0, `NewRange is 0`);
                currentWClient.updateBlockRangeInfo({
                    blocks: newRange
                });
                return fetchPaged(client, filter, range, knownLimits);
            }

            currentWClient.updateBlockRangeInfo({
                blocks: 0
            });
            return fetchPaged(client, filter, range, knownLimits);
        }
    }
}

namespace LogsFetcher {
    export async function fetch (client: WClient, fromBlock: number, toBlockExcluded: number, blockRange: number, filter: RpcTypes.Filter) {

        const MAX_RESULTS = client.blockRangeLimits?.results ?? 10_000;
        return await client.call(async wClient => {
            let arr = await wClient.rpc.eth_getLogs({
                ...filter,
                fromBlock: $hex.ensure(fromBlock),
                toBlock: $hex.ensure(toBlockExcluded),
            }) as RpcTypes.Log[];
            if (arr.length > 0 && arr.length % MAX_RESULTS === 0) {
                $logger.log(`Too many results: ${arr.length} at block ${fromBlock} to ${toBlockExcluded}. Fetching sub-ranges.`);
                let firstBlock = arr[0].blockNumber;
                let lastBlock = arr[arr.length - 1].blockNumber;
                $require.lt(firstBlock, lastBlock, `Single-block response would cause an infinite loop.`);

                let { result } = await fetch (client, lastBlock, toBlockExcluded, blockRange, filter);

                // The sub-range query includes the last block, as some results in the same block might otherwise be skipped
                arr = arr.filter(x => x.blockNumber !== lastBlock);
                arr = arr.concat(result.paged);
            }
            return {
                paged: arr,
                fromBlock,
                toBlockExcluded: toBlockExcluded,
                blockRange
            }
        });
    }
}

namespace Blocks {
    export async function getBlock(client: Web3Client, block: string | bigint | number | Date, $default: string | number): Promise<number> {
        if (block == null) {
            return await getBlockNumber(client, $default);
        }
        if (block instanceof Date) {
            let resolver = di.resolve(BlockDateResolver, client);
            return resolver.getBlockNumberFor(block);
        }
        return await getBlockNumber(client, block);
    };
    export async function getBlockNumber(client: Web3Client, block: number | string | bigint) {
        if (typeof block === 'number') {
            return block;
        }
        if (typeof block === 'bigint') {
            return Number(block);
        }
        if (block == null || block === 'latest') {
            let nr = await client.getBlockNumber();
            return Number(nr);
        }
        if (block.startsWith('0x')) {
            return Number(block);
        }
        throw new Error(`Invalid block number`);
    };
}
