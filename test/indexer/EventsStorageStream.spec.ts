import { UTest } from 'atma-utest';
import { Directory } from 'atma-io';
import assert from 'assert';
import { EventsIndexer } from 'dequanto/indexer/EventsIndexer';
import { $contract } from 'dequanto/utils/$contract';

const directory = './test/tmp/indexer-stream/';
const contract = {
    address: '0x1234',
    client: {
        platform: 'hardhat', network: 'test', blockTimeAvg: 12_000,
        async getBlocks(blocks: number[]) {
            return blocks.map(number => ({ number, timestamp: number * 12 }));
        }
    },
    abi: ['uint256', 'string'].map(type => ({
        type: 'event', name: 'Updated', inputs: [{ type, name: 'value', indexed: type === 'uint256' }]
    })),
    async $getPastLogsParsed(abis, options) {
        const { fromBlock, toBlock, params } = options;
        const types = abis.map(x => x.inputs[0].type);
        calls.push([fromBlock, toBlock, ...types]);
        for (let block = fromBlock; block <= toBlock; block++) {
            const logs = [];
            if (block % 2 === 0) {
                for (const index of [2, 1, 0]) {
                    const type = index === 1 ? 'string' : 'uint256';
                    const value = block * 10 + index;
                    if (!types.includes(type) || (params && params.value !== value)) {
                        continue;
                    }
                    logs.push({
                        event: 'Updated', id: block * 100_000 + index, blockNumber: block, logIndex: index,
                        topic0: $contract.keccak256('Updated(' + type + ')'),
                        params: { value: type === 'string' ? String(value) : BigInt(value) },
                    });
                }
            }
            await options.onProgress({ logs, latestBlock: block, completed: block === toBlock });
        }
    }
};
const calls = [];
const number = 'Updated(uint256)';
const string = 'Updated(string)';
const options = { fromBlock: 1, toBlock: 9 };
function indexer(name: string) {
    return new EventsIndexer(contract as any, { name, fs: { directory, blocksPerFile: 3 } });
}

UTest.create({
    async $before() {
        if (await Directory.existsAsync(directory)) {
            await Directory.removeAsync(directory);
        }
    },
    async $after() {
        await Directory.removeAsync(directory);
    },
    async 'samples only missing blocks before streaming and persisting timestamps'() {
        const requests: number[][] = [];
        const source = {
            ...contract,
            client: {
                ...contract.client,
                async getBlocks(blocks: number[]) {
                    requests.push(blocks);
                    return contract.client.getBlocks(blocks);
                }
            },
            async $getPastLogsParsed(abis, options) {
                const logs = Array.from({ length: 23 }, (_, i) => 23 - i).flatMap(blockNumber =>
                    [0, 1].map(logIndex => ({
                        event: 'Updated', blockNumber, logIndex, id: blockNumber * 100_000 + logIndex,
                        blockTimestamp: blockNumber === 2 && logIndex === 1 ? 25 : undefined,
                        topic0: $contract.keccak256(number), params: { value: 1n },
                    }))
                );
                await options.onProgress({ logs, completed: true, latestBlock: 23 });
            }
        };
        const config = { name: 'timestamps', fs: { directory, blocksPerFile: 10 } };
        const db = new EventsIndexer(source as any, config);
        const range = { fromBlock: 1, toBlock: 23 };
        const timestamps = [];
        for await (const page of db.getPastLogsStream(number, range)) {
            for (const log of page.logs) {
                assert.strictEqual(log.blockTimestamp, log.blockNumber === 2 ? 25 : log.blockNumber * 12);
                timestamps.push(log.blockTimestamp);
            }
        }
        eq_(timestamps.length, 46);
        const cached = await new EventsIndexer(source as any, config).getPastLogs(number, range);
        eq_(cached.infos.cached, 46);
        deepEq_(cached.logs.map(x => x.blockTimestamp), timestamps);
        deepEq_(requests, [[1, 22, 23]]);
    },
    async 'rejects missing timestamp anchors before delivering or saving the page'() {
        const source = {
            ...contract,
            client: { ...contract.client, async getBlocks() { return [null]; } },
        };
        const db = new EventsIndexer(source as any, { name: 'missing-anchor', fs: { directory } });
        const stream = db.getPastLogsStream(number, { fromBlock: 2, toBlock: 2 });
        await assert.rejects(stream.next(), /Block was not loaded: 2/);
        deepEq_(await db.store.fetch(), []);
        deepEq_(await db.storeMeta.fetch(), []);
    },
    async 'combines partial per-topic coverage in order and persists gaps including empty blocks'() {
        const db = indexer('partial');
        await db.getPastLogs(number, { fromBlock: 1, toBlock: 4 });
        await db.getPastLogs(string, { fromBlock: 3, toBlock: 6 });
        calls.length = 0;
        const logs = [];
        const pages = [];
        for await (const page of db.getPastLogsStream('Updated', { ...options, storage: { batchSize: 1 } })) {
            pages.push(page);
            logs.push(...page.logs);
            eq_(page.blocks.total, 9);
            eq_(page.infos.cached + page.infos.fetched, logs.length);
        }
        deepEq_(calls, [[1, 2, 'string'], [5, 6, 'uint256'], [7, 9, 'uint256', 'string']]);
        deepEq_(logs.map(x => x.id), [2, 4, 6, 8].flatMap(b => [0, 1, 2].map(i => b * 100_000 + i)));
        eq_(pages.filter(x => x.completed).length, 1);
        eq_(pages.at(-1).completed, true);
        deepEq_(pages.at(-1).infos, { cached: 6, fetched: 6 });
        eq_(pages.at(-1).blocks.loaded, 9);
        eq_(pages.every((p, i) => i === 0 || p.blocks.loaded >= pages[i - 1].blocks.loaded), true);

        calls.length = 0;
        const cached = [];
        for await (const page of indexer('partial').getPastLogsStream('Updated', {
            ...options, storage: { concurrency: 2, batchSize: 2 }
        })) {
            eq_(page.logs.length <= 2, true);
            cached.push(...page.logs);
            eq_(page.infos.cached, cached.length);
            eq_(page.infos.fetched, 0);
            eq_(page.completed, page.blocks.loaded === 9);
        }
        const all = await indexer('partial').getPastLogs('Updated', options);
        assert.deepStrictEqual(cached, all.logs);
        eq_(typeof cached[0].params.value, 'bigint');
        deepEq_(calls, []);
    },
    async 'one storage iterator spans multiple RPC pages with different topic coverage'() {
        const db = indexer('cursor');
        await db.getPastLogs(number, options);
        const original = db.store.fetchStream.bind(db.store);
        let scans = 0;
        db.store.fetchStream = filter => {
            scans++;
            return original(filter);
        };
        const logs = [];
        for await (const page of db.getPastLogsStream('Updated', options)) {
            logs.push(...page.logs);
        }
        eq_(scans, 1);
        deepEq_(logs.map(x => x.id), [2, 4, 6, 8].flatMap(b => [0, 1, 2].map(i => b * 100_000 + i)));
    },
    async 'storage errors reject the waiting consumer without fetching remote gaps'() {
        const db = indexer('error');
        await db.getPastLogs(number, { fromBlock: 1, toBlock: 3 });
        calls.length = 0;
        db.store.fetchStream = async function* () {
            throw new Error('Failed to read the cache');
        };
        const stream = db.getPastLogsStream(number, options);
        await assert.rejects(stream.next(), /Failed to read the cache/);
        eq_((await stream.next()).done, true);
        deepEq_(calls, []);
    },
    async 'empty ranges and filtered scans have separate persistent coverage'() {
        const db = indexer('filtered');
        const filter = { ...options, params: { value: 42 } };
        for await (const page of db.getPastLogsStream(number, filter)) {
            eq_(page.infos.cached, 0);
        }
        await db.getPastLogs(number, options);
        calls.length = 0;
        const ids = [];
        for await (const page of indexer('filtered').getPastLogsStream(number, filter)) {
            ids.push(...page.logs.map(x => x.id));
        }
        deepEq_(ids, [400_002]);
        const pages = [];
        for await (const page of db.getPastLogsStream(number, { fromBlock: 9, toBlock: 9 })) {
            pages.push(page);
        }
        eq_(pages.length, 1);
        eq_(pages[0].completed, true);
        deepEq_(pages[0].logs, []);
        deepEq_(pages[0].blocks, { loaded: 1, total: 1 });
        deepEq_(calls, []);
    },
    async 'custom fetch-only stores keep filtering, ordering and backpressure'() {
        const store = {
            fetch: async () => [2, 1, 0].map(id => ({ id, blockNumber: 0, logIndex: id, event: 'X' }))
        };
        const db = new EventsIndexer(contract as any, {
            store: store as any,
            storeMeta: { fetch: async () => [{ event: '*', ranges: [[0, 0]], lastBlock: 0 }] } as any
        });
        const pages = [];
        for await (const page of db.getPastLogsStream('*', { fromBlock: 0, toBlock: 0, storage: { batchSize: 1 } })) {
            pages.push(page);
        }
        deepEq_(pages.map(x => x.logs[0].id), [0, 1, 2]);
        deepEq_(pages.map(x => x.logs[0].blockTimestamp), [0, 0, 0]);
        deepEq_(pages.map(x => x.completed), [false, false, true]);
        deepEq_(pages.map(x => x.infos.cached), [1, 2, 3]);
    },
    async 'breaking a cached scan closes the iterator before RPC and leaves metadata untouched'() {
        let closed = false;
        let reads = 0;
        const store = {
            async *fetchStream() {
                try {
                    for (let id = 1; id <= 4; id++) {
                        reads++;
                        yield [{ blockNumber: id, id, topic0: $contract.keccak256(number) }];
                    }
                } finally {
                    closed = true;
                }
            }
        };
        const db = new EventsIndexer(contract as any, {
            store: store as any,
            storeMeta: { fetch: async () => [{ event: $contract.keccak256(number), ranges: [[1, 4]], lastBlock: 4 }] } as any
        });
        calls.length = 0;
        for await (const page of db.getPastLogsStream(number, options)) {
            eq_(page.logs.length, 1);
            break;
        }
        eq_(reads, 1);
        eq_(closed, true);
        deepEq_(calls, []);
    },
});
