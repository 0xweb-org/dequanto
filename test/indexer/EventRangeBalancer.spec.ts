import { UTest } from 'atma-utest';
import assert from 'assert';
import { EthWeb3Client } from 'dequanto/clients/EthWeb3Client';
import { EventsIndexer } from 'dequanto/indexer/EventsIndexer';
import { EventRangeBalancer, EventRangeLimits } from 'dequanto/indexer/EventRangeBalancer';
import { WETH } from 'dequanto/prebuilt/weth/WETH/WETH';

async function fixture(results: (blocks: number, call: number) => number = () => 0) {
    const client = new EthWeb3Client({ endpoints: [{ url: 'https://mock.invalid' }] });
    const endpoint = await client.pool.getWrappedWeb3();
    const calls: number[] = [];
    const starts: number[] = [];
    endpoint.rpc.eth_getLogs = async filter => {
        const from = Number(filter.fromBlock);
        const size = Number(filter.toBlock) - from + 1;
        starts.push(from);
        calls.push(size);
        const count = results(size, calls.length);
        return Array.from({ length: count }, (_, logIndex) => ({
            blockNumber: from, blockTimestamp: from * 12, logIndex, topics: [], data: '0x',
        })) as any;
    };
    const db = new EventsIndexer(new WETH(undefined, client, null), {
        store: { fetch: async () => [], upsertMany: async logs => logs } as any,
        storeMeta: { fetch: async () => [], upsertMany: async rows => rows } as any,
    });
    async function read(total: number, blockRangeLimits?: EventRangeLimits) {
        const pages = [];
        for await (const page of db.getPastLogsStream('*', { fromBlock: 1, toBlock: total, blockRangeLimits })) {
            pages.push(page);
        }
        eq_(pages.at(-1).blocks.loaded, total);
        eq_(pages.filter(x => x.completed).length, 1);
    }
    return { client, endpoint, calls, starts, db, read };
}

UTest.create({
    async 'empty pages skip the intermediate probe and stay within the requested interval'() {
        const { read, calls, starts } = await fixture();
        await read(222_211);
        deepEq_(calls, [1_000, 50_000, 171_211]);
        deepEq_(starts, [1, 1_001, 51_001]);
    },
    'sparse probes accelerate within the density target and configured cap'() {
        const next = (results: number, limits: EventRangeLimits = {}) => {
            const range = new EventRangeBalancer(limits).forTopics(['A']);
            return range.nextBlockRange({ blocks: 1_000, results });
        };
        eq_(next(6), 50_000);
        eq_(next(100), 50_000);
        eq_(next(101), 10_000);
        eq_(next(6, { maxBlocks: 20_000 }), 20_000);
        eq_(next(6, { targetResults: 200 }), 10_000);
        eq_(next(50_000), 100);
    },
    async 'carries the last successful estimate across cached intervals'() {
        const { read, calls, starts, db } = await fixture();
        db.storeMeta.fetch = async () => [{ event: '*', lastBlock: 200, ranges: [[101, 200]] }];
        await read(2_000, { initialBlocks: 100 });
        deepEq_(calls, [100, 1_000, 800]);
        deepEq_(starts, [1, 201, 1_201]);
    },
    async 'fixed blocks override adaptive sizing and direct clients retain their default'() {
        const { read, calls, client } = await fixture();
        await read(350, { blocks: 150, initialBlocks: 10, maxBlocks: 20 });
        eq_(client.pool.MINIMUM_BLOCK_RANGE, 200);
        await client.getPastLogs({ fromBlock: '0x1', toBlock: '0x1000' });
        deepEq_(calls, [150, 150, 50, 4_096]);
    },
    async 'uses actual provider-capped sizes, smooths density and clamps to one block'() {
        const { read, calls, endpoint } = await fixture((size, call) => call === 1 ? 20 : 100);
        endpoint.updateBlockRangeInfo({ blocks: 10 });
        await read(17, { initialBlocks: 150, targetResults: 10 });
        deepEq_(calls, [10, 5, 1, 1]);
    },
    async 'non-streaming queries also respect the adaptive maximum'() {
        const { db, calls } = await fixture();
        await db.getPastLogs('*', { fromBlock: 1, toBlock: 25, blockRangeLimits: { initialBlocks: 2, maxBlocks: 10 } });
        deepEq_(calls, [2, 10, 10, 3]);
    },
    async 'result limits shrink the retry without restricting a later sparse query'() {
        const { read, calls, starts, endpoint } = await fixture((size, call) => {
            if (call === 1) {
                throw new Error('query returned more than 10,000 results');
            }
            return 0;
        });
        await read(1_000);
        eq_(endpoint.blockRangeLimits.blocks, Infinity);
        eq_(endpoint.blockRangeLimits.results, 10_000);
        await read(1_000);
        deepEq_(calls, [1_000, 500, 500, 1_000]);
        deepEq_(starts, [1, 1, 501, 1]);
    },
    async 'a genuine provider block cap is reused'() {
        const { read, calls, endpoint } = await fixture(size => {
            if (size > 100) {
                throw new Error('maximum range of 100 blocks');
            }
            return 0;
        });
        await read(250);
        await read(150, { blocks: 150 });
        deepEq_(calls, [250, 100, 100, 50, 100, 50]);
        eq_(endpoint.blockRangeLimits.blocks, 100);
    },
    async 'single-block errors propagate without poisoning later calls'() {
        const { read, calls } = await fixture((size, call) => {
            if (call === 1) {
                throw new Error('too many results');
            }
            return 0;
        });
        await assert.rejects(read(1), (error: Error) => error.message === 'too many results');
        await read(5);
        deepEq_(calls, [1, 5]);
    },
    'isolates topic selections and validates limits'() {
        const balancer = new EventRangeBalancer();
        const getSize = balancer.forTopics(['A']).nextBlockRange;
        eq_(getSize(), 1_000);
        eq_(getSize({ blocks: 150, results: 6_000 }), 125);
        eq_(getSize({ blocks: 125, results: 1_250 }), 200);
        eq_(balancer.forTopics(['B']).nextBlockRange(), 1_000);
        for (const key of ['initialBlocks', 'targetResults', 'maxBlocks', 'blocks']) {
            assert.throws(() => new EventRangeBalancer({ [key]: 0 }), /positive integer/);
        }
    }
});
