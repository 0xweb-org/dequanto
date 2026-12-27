import alot from 'alot';
import memd from 'memd';
import { BlockDateResolver } from 'dequanto/blocks/BlockDateResolver';
import { ContractBase, TEventLogOptions } from 'dequanto/contracts/ContractBase';
import { ContractCreationResolver } from 'dequanto/contracts/ContractCreationResolver';
import { BlockchainExplorerFactory } from 'dequanto/explorer/BlockchainExplorerFactory';
import { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem';
import type { IStorageStreamOptions } from 'dequanto/json/JsonArrayMultiStore';
import { $require } from 'dequanto/utils/$require';
import { TAddress } from 'dequanto/models/TAddress';
import { IEventsIndexerMetaStore, IEventsIndexerStore, TEventsIndexerItem, TEventsIndexerMeta } from './storage/interfaces';
import { FsEventsIndexerStore } from './storage/FsEventsIndexerStore';
import { FsEventsMetaStore } from './storage/FsEventsMetaStore';
import { class_Dfr } from 'atma-utils';
import { TLogsRangeProgress } from 'dequanto/clients/Web3Client';
import { EventRangeBalancer, EventRangeLimits } from './EventRangeBalancer';
import { TEth } from 'dequanto/models/TEth';
import { l } from 'dequanto/utils/$logger';
import { PackedRanges } from 'dequanto/class/PackedRanges';
import { EventAbiIndex } from './EventAbiIndex';


export class EventsIndexer <TContract extends ContractBase> {

    public store: IEventsIndexerStore
    public storeMeta: IEventsIndexerMetaStore
    private eventAbi: EventAbiIndex;

    constructor(public contract: TContract, public options: {
        // Load events from a contract deployed to multiple addresses
        addresses?: TAddress[]
        name?: string
        initialBlockNumber?: number
        store?: IEventsIndexerStore
        storeMeta?: IEventsIndexerMetaStore
        fs?: {
            /** Used as the base directory. Later, the contract name and address hash are appended */
            directory?: string

            /** Partition width for new stores. Overrides rangeSeconds. */
            blocksPerFile?: number
            /** Default ten minutes. Existing stores keep their original partitions. */
            rangeSeconds?: number
            /** Average block duration in milliseconds. Defaults to the client's value. */
            blockTimeAvg?: number
        }
    }) {
        this.eventAbi = new EventAbiIndex(contract.abi);

        this.store = options?.store ?? new FsEventsIndexerStore(contract, {
            addresses: this.options.addresses,
            name: this.options.name,
            initialBlockNumber: this.options.initialBlockNumber,
            fs: options?.fs
        });

        this.storeMeta = options?.storeMeta ?? new FsEventsMetaStore(contract, {
            addresses: this.options.addresses,
            name: this.options.name,
            fs: {
                directory: options?.fs?.directory,
            }
        });
    }

    async mergeStorages (store: IEventsIndexerStore) {
        this.store.merge(store);
    }

    /** @deprecated For migration only */
    async fsEnsureMigrated () {
        $require.True(this.store instanceof FsEventsIndexerStore);
        $require.True(this.storeMeta instanceof FsEventsMetaStore);

        await (this.store as FsEventsIndexerStore<TContract>).ensureMigrated();
        await (this.storeMeta as FsEventsMetaStore<TContract>).ensureMigrated();
    }

    /** A name selects all overloads. A canonical signature such as Updated(uint256) or a full topic0 selects one. */
    async getPastLogs <
        TLogName extends GetEventLogNames<TContract>,
    > (
        event: EventQuery<TLogName>,
        filter?: {
            fromBlock?: number
            toBlock?: number
            blockRangeLimits?: EventRangeLimits
            /** Filters indexed arguments only. The query must resolve to one concrete event. */
            params?: Partial<TContract['Types']['Events'][TLogName]['outputParams']>
        }
    ): Promise<{
        logs: ITxLogItem<GetTypes<TContract>['Events'][TLogName]['outputParams']>[],
        infos: {
            fetched: number,
            cached: number,
        }
    }> {
        let contract = this.contract;
        let client = contract.client;
        let fromBlock = filter?.fromBlock;
        let events = this.resolveEvents(event, filter?.params);
        let toBlock = filter?.toBlock ?? await client.getBlockNumber();
        let filterKey = this.getFilterKey(filter?.params);
        let ranges = await this.getRanges(events, this.options.initialBlockNumber, toBlock, {
            fromBlock,
            filterKey
        });
        let { logs, infos } = await this.getPastLogsRanges(ranges, events, toBlock, {
            blockRangeLimits: filter?.blockRangeLimits,
            params: filter?.params as any
        });
        return {
            logs: logs as any,
            infos,
        };
    }

    /**
     * Streams cached files and missing RPC pages in block and log order.
     * Storage defaults to three concurrent reads and one batch per file. Splitting
     * batches limits delivery size, but each file is still decoded in full.
     * Stores implementing only fetch() materialize each requested cache interval.
     */
    async * getPastLogsStream <
        TLogName extends GetEventLogNames<TContract>,
    > (
        event: EventQuery<TLogName>,
        options?: {
            // Includes block
            fromBlock?: number
            // Includes block
            toBlock?: number
            blockRangeLimits?: EventRangeLimits
            /** Filesystem prefetch and batch limits, independent of RPC pagination. */
            storage?: IStorageStreamOptions
            /** Filters indexed arguments only. The event query must resolve to one concrete event. */
            params?: Partial<TContract['Types']['Events'][TLogName]['outputParams']>
        },
    ): AsyncGenerator<
        TLogsRangeProgress<
            ITxLogItem<GetTypes<TContract>['Events'][TLogName]['outputParams'], string>
        >       // Next result
        , void  // Returns void
        , void  // next does not receive any parameters
    > {
        let contract = this.contract;
        let client = contract.client;
        let fromBlock = options?.fromBlock;
        let events = this.resolveEvents(event, options?.params);
        let toBlock = options?.toBlock ?? await client.getBlockNumber();
        let filterKey = this.getFilterKey(options?.params);
        let ranges = await this.getRanges(events, this.options.initialBlockNumber, toBlock, {
            fromBlock,
            filterKey
        });

        let dfrInner = new class_Dfr<any>();
        let dfrOuter = new class_Dfr<any>();

        let producer = this.getPastLogsRanges(ranges, events, toBlock, {
            params: options?.params,
            blockRangeLimits: options?.blockRangeLimits,
            streamed: true,
            storage: options?.storage,
            async onProgress (info) {
                dfrInner.resolve(info);
                await dfrOuter;
            }
        });

        // A failed fetch or write may never emit another progress update.
        producer.then(() => {
            dfrInner.resolve(null);
        }, error => {
            dfrInner.reject(error);
        });

        while (true) {
            let result = await dfrInner;
            if (result == null) {
                return;
            }
            dfrOuter.defer();
            dfrInner.defer();

            let resumed = false;
            try {
                yield result;
                resumed = true;
            } finally {
                if (result.completed) {
                    // The last progress update can precede the final metadata write.
                    dfrOuter.resolve();
                    await producer;
                } else if (resumed) {
                    dfrOuter.resolve();
                } else {
                    // A consumer break or throw must stop the producer at this page.
                    dfrOuter.reject(new Error('Log stream closed by consumer'));
                    await producer.catch(() => {});
                }
            }
            if (result.completed) {
                return;
            }
        }
    }

    async removeCached (params?: {
        fromBlock: number
    }) {
        let events = await this.store.fetch({ fromBlock: params.fromBlock });
        l`Removing ${events.length} from Block #${params.fromBlock}...`;
        await this.store.removeMany(events);

        let metas = await this.storeMeta.fetch();
        let lastBlock = (params?.fromBlock ?? 0) - 1;
        if (lastBlock < 0) {
            // Remove all metadata
            await this.storeMeta.removeMany(metas)
        } else {
            // Adjust lastBlock and ranges
            metas.forEach(x => {
                x.lastBlock = Math.min(x.lastBlock, lastBlock);
                x.ranges = PackedRanges.pickTo(x.ranges, x.lastBlock);
            });
            await this.storeMeta.upsertMany(metas);
        }
    }

    private async getRanges (events: string[], initialBlockNumber: number, toBlock: number, opts: {
        fromBlock?: number
        filterKey?: string
    }): Promise<TRangeLoader> {
        let fromBlock = opts?.fromBlock ?? initialBlockNumber ?? await this.getInitialBlockNumber();
        if (fromBlock != null) {
            $require.lte(fromBlock, toBlock, `Invalid block range order`);
        }
        let logsMetaArr = await this.storeMeta.fetch();
        let eventsBlock = alot(logsMetaArr)
            .filter(x => x.filterKey == opts?.filterKey)
            .toDictionary(x => this.eventAbi.uniqueTopic(x.event) ?? x.event, x => x);

        const logsMeta = events.map(event => ({
            event,
            lastBlock: eventsBlock[event]?.lastBlock ?? fromBlock - 1,
            ranges: eventsBlock[event]?.ranges ?? [],
            filterKey: opts.filterKey,
        }));
        return { fromBlock, plan: planRanges(logsMeta, fromBlock, toBlock), current: logsMeta };
    }

    private async getPastLogsRanges (
        ranges: TRangeLoader, events: string[], toBlock: number, options: TLoadOptions
    ) {
        const fromBlock = ranges.fromBlock;
        const total = toBlock - fromBlock + 1;
        const started = Date.now();
        const infos = { cached: 0, fetched: 0 };
        const balancer = new EventRangeBalancer(options.blockRangeLimits);
        const filterKey = this.getFilterKey(options.params);

        const report: ReportPage = async (logs, latestBlock, cached, completed) => {
            infos.cached += cached;
            infos.fetched += logs.length - cached;
            const loaded = latestBlock - fromBlock + 1;
            const blocksPerSecond = loaded * 1_000 / Math.max(1, Date.now() - started);
            await options.onProgress({
                logs, paged: logs, latestBlock, completed,
                blocks: { loaded, total },
                blocksPerSecond,
                timeLeftSeconds: blocksPerSecond > 0 ? (total - loaded) / blocksPerSecond : 0,
                infos: { ...infos },
            });
        };

        for (const range of ranges.plan) {
            const filter = { fromBlock: range.fromBlock, toBlock: range.toBlock + 1, events: range.cached, filterKey };
            const cache = options.streamed && range.cached.length > 0
                ? new CachedLogCursor(this.getItemsFromStoreStream(filter, options.storage))
                : null;
            const consume = async (logs: TEventsIndexerItem[], end: number, completed: boolean) => {
                if (!options.streamed) {
                    infos.fetched += logs.length;
                    return;
                }
                logs.sort(compareLogs);
                const final = completed && end === toBlock;
                if (cache == null) {
                    await report(logs, end, 0, final);
                } else {
                    await cache.mergePage(logs, end, final, report);
                }
            };
            try {
                if (range.missing.length === 0) {
                    await consume([], range.toBlock, true);
                } else {
                    await this.fetchRange(range, ranges, {
                        ...options,
                        blockRangeLimits: balancer.forTopics(range.missing),
                    }, consume);
                }
            } finally {
                await cache?.close();
            }
        }

        if (!options.streamed) {
            const logs = await this.getItemsFromStore({ fromBlock, toBlock: toBlock + 1, events, filterKey });
            infos.cached = logs.length - infos.fetched;
            return { logs, infos };
        }
    }

    private async fetchRange (
        range: TRange, ranges: TRangeLoader, options: TEventLogOptions<any>,
        consume: (logs: TEventsIndexerItem[], end: number, completed: boolean) => Promise<void>
    ) {
        let buffer: TEventsIndexerItem[] = [];
        let saved = Date.now();
        let completed = false;
        const persist = async (end: number) => {
            await this.upsert(buffer, range.missing, ranges, range.fromBlock, end, options);
            buffer = [];
            saved = Date.now();
        };
        const fetchOptions: TEventLogOptions<any> = {
            streamed: true,
            addresses: this.options.addresses,
            fromBlock: range.fromBlock,
            toBlock: range.toBlock,
            blockRangeLimits: options.blockRangeLimits,
            params: options.params,
            onProgress: async chunk => {
                await this.ensureBlockTimestamps(chunk.logs);
                for (const log of chunk.logs) {
                    buffer.push(log);
                }
                completed = chunk.completed;
                const end = completed ? range.toBlock : chunk.latestBlock;
                if (!completed && (buffer.length >= 10_000 || Date.now() - saved >= 120_000)) {
                    await persist(end);
                }
                await consume(chunk.logs, end, completed);
            }
        };
        if (range.missing[0] === '*') {
            await this.contract.getPastLogs(range.missing, fetchOptions);
        } else {
            const abi = range.missing.map(topic => this.eventAbi.byTopic.get(topic));
            await this.contract.$getPastLogsParsed(abi, fetchOptions);
        }
        // Some providers finish an empty range without a progress callback.
        if (!completed) {
            await consume([], range.toBlock, true);
        }
        await persist(range.toBlock);
    }

    private async ensureBlockTimestamps(logs: ITxLogItem[]) {
        if (logs.every(log => log.blockTimestamp != null)) {
            return;
        }
        const timestamps = new Map<number, number>();
        const missing = new Set<number>();
        for (const log of logs) {
            const timestamp = log.blockTimestamp ?? log.log?.blockTimestamp;
            if (timestamp != null) {
                timestamps.set(log.blockNumber, Number(timestamp));
                missing.delete(log.blockNumber);
            } else if (!timestamps.has(log.blockNumber)) {
                missing.add(log.blockNumber);
            }
        }
        if (missing.size > 0) {
            const resolver = new BlockDateResolver(this.contract.client);
            const resolved = await resolver.getTimestamps([...missing], { sampleEvery: 20 });
            for (const block of resolved) {
                if (!Number.isSafeInteger(block.timestamp)) {
                    throw new Error(`Invalid timestamp for block ${block.number}`);
                }
                timestamps.set(block.number, block.timestamp);
            }
        }
        for (const log of logs) {
            log.blockTimestamp ??= timestamps.get(log.blockNumber);
        }
    }

    private async *getItemsFromStoreStream(filter: TStoreFilter, storage?: IStorageStreamOptions) {
        if (this.store.fetchStream == null) {
            const logs = await this.getItemsFromStore(filter);
            const size = storage?.batchSize ?? Math.max(1, logs.length);
            if (!Number.isSafeInteger(size) || size <= 0) {
                throw new Error('batchSize must be a positive integer');
            }
            for (let i = 0; i < logs.length; i += size) {
                yield logs.slice(i, i + size);
            }
            return;
        }
        const { fromBlock, toBlock } = filter;
        for await (const items of this.store.fetchStream({ fromBlock, toBlock, ...storage })) {
            yield await this.selectLogs(items, filter);
        }
    }

    private async getItemsFromStore(filter: TStoreFilter) {
        return this.selectLogs(await this.store.fetch(filter), filter);
    }

    private async selectLogs(items: TEventsIndexerItem[], filter: TStoreFilter) {
        const topics = new Set(filter.events);
        const logs = items.filter(item => {
            if (item.blockNumber < filter.fromBlock || item.blockNumber >= filter.toBlock || item.filterKey != filter.filterKey) {
                return false;
            }
            return topics.has('*') || topics.has(item.topic0?.toLowerCase() ?? this.eventAbi.uniqueTopic(item.event));
        }).sort(compareLogs);
        // Older cache files may predate blockTimestamp.
        await this.ensureBlockTimestamps(logs);
        return logs;
    }

    private resolveEvents(event: EventQuery<GetEventLogNames<TContract>>, params?: object) {
        let events = this.eventAbi.resolve((Array.isArray(event) ? event : [event]) as string[]);
        if (params != null && (events.length !== 1 || events[0] === '*')) {
            throw new Error('Parameter filtering requires a single concrete event');
        }
        return events;
    }

    private getFilterKey (params) {
        if (params == null) {
            return;
        }
        let arr = Array.isArray(params)
            ? params
            : Object.keys(params).map(key => `${key}=${params[key]}`);
        return arr.join('_');
    }

    private async getInitialBlockNumber () {
        let client = this.contract.client;
        if (client.platform !== 'hardhat') {
            let explorer = await BlockchainExplorerFactory.get(this.contract.client.platform);
            let deployment = new ContractCreationResolver(client, explorer);
            let contractInfo = await deployment.getInfo(this.contract.address);
            return $require.Number(contractInfo.block, `Contract deployment was not resolved from the blockchain explorer`);
        }
        return 0;
    }

    @memd.deco.queued()
    private async upsert (
        logs: TEventsIndexerItem[],
        events: string[],
        ranges: TRangeLoader,
        fromBlock: number,
        latestBlock: number,
        options: { params? }
    ) {
        let filterKey = this.getFilterKey(options?.params);
        if (logs?.length > 0) {
            if (filterKey != null) {
                for (const log of logs) {
                    log.filterKey = filterKey;
                }
            }
            await this.store.upsertMany(logs);
        }
        const logsMeta = events.map(event => {
            const currentMeta = ranges.current.find(x => x.event === event);
            currentMeta.ranges = PackedRanges.union([currentMeta.ranges, [[fromBlock, latestBlock]]]);
            currentMeta.lastBlock = Math.max(currentMeta.lastBlock, latestBlock);
            return currentMeta;
        });
        await this.storeMeta.upsertMany(logsMeta);
    }
}

type TLoadOptions = Omit<TEventLogOptions<any>, 'blockRangeLimits'> & {
    storage?: IStorageStreamOptions
    blockRangeLimits?: EventRangeLimits
};
type ReportPage = (logs: TEventsIndexerItem[], end: number, cached: number, completed: boolean) => Promise<void>;

/** Each interval has a fixed set of covered topics. Metadata ranges have inclusive ends. */
function planRanges(meta: TEventsIndexerMeta[], from: number, to: number): TRange[] {
    const boundaries = new Set([from, to + 1]);
    for (const { ranges } of meta) {
        for (const [start, end] of ranges) {
            if (start <= to && end >= from) {
                boundaries.add(Math.max(start, from));
                boundaries.add(Math.min(end, to) + 1);
            }
        }
    }
    const edges = [...boundaries].sort((a, b) => a - b);
    const positions = meta.map(() => 0);
    const plan: TRange[] = [];
    for (let i = 0; i < edges.length - 1; i++) {
        const start = edges[i];
        const cached: string[] = [];
        const missing: string[] = [];
        meta.forEach(({ event, ranges }, index) => {
            while (ranges[positions[index]]?.[1] < start) {
                positions[index]++;
            }
            if (ranges[positions[index]]?.[0] <= start) {
                cached.push(event);
            } else {
                missing.push(event);
            }
        });
        plan.push({ fromBlock: start, toBlock: edges[i + 1] - 1, cached, missing });
    }
    return plan;
}

/** Keep a single ordered storage iterator across RPC pages, retaining at most one partially consumed batch. */
class CachedLogCursor {
    private batch: TEventsIndexerItem[] = [];
    private offset = 0;
    private done = false;

    constructor(private source: AsyncGenerator<TEventsIndexerItem[]>) {}

    async close() {
        await this.source.return(undefined);
    }

    private async peek() {
        while (!this.done && this.offset === this.batch.length) {
            const next = await this.source.next();
            this.done = next.done === true;
            this.batch = next.value ?? [];
            this.offset = 0;
        }
        return this.batch[this.offset];
    }

    async mergePage(remote: TEventsIndexerItem[], end: number, final: boolean, report: ReportPage) {
        let index = 0;
        while ((await this.peek())?.blockNumber <= end) {
            const start = this.offset;
            while (this.batch[this.offset]?.blockNumber <= end) {
                this.offset++;
            }
            const cached = this.batch.slice(start, this.offset);
            const last = cached[cached.length - 1];
            // Only the last block needs a lookahead, as a batch boundary can split a block.
            const atEnd = last.blockNumber === end;
            const more = atEnd && (await this.peek())?.blockNumber === end;
            if (atEnd && !more) {
                await report(cached.concat(remote.slice(index)).sort(compareLogs), end, cached.length, final);
                return;
            }

            const begin = index;
            while (index < remote.length && compareLogs(remote[index], last) < 0) {
                index++;
            }
            const logs = begin === index ? cached : cached.concat(remote.slice(begin, index)).sort(compareLogs);
            await report(logs, more ? end - 1 : last.blockNumber, cached.length, false);
        }
        // Include trailing empty blocks in progress even when neither source returned logs.
        await report(remote.slice(index), end, 0, final);
    }
}

function compareLogs(a: TEventsIndexerItem, b: TEventsIndexerItem) {
    return a.blockNumber - b.blockNumber || a.logIndex - b.logIndex;
}

type TStoreFilter = {
    fromBlock: number
    toBlock: number
    events: string[]
    filterKey?: string
}

type TRange = {
    fromBlock: number
    toBlock: number
    cached: string[]
    missing: string[]
}

type TRangeLoader = {
    fromBlock: number
    current: TEventsIndexerMeta[]
    plan: TRange[]
}

type GetEventLogNames<T extends ContractBase> = keyof T['Types']['Events'];
type EventReference<T> = T | `${T & string}(${string})` | TEth.Hex;
type EventQuery<T> = EventReference<T> | EventReference<T>[] | '*';
type GetTypes<T extends ContractBase> = T['Types'];
