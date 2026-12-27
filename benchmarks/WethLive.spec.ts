// Opt-in live benchmark. Set WETH_MODE to cold, resume, warm-1, warm-3, warm-5 or slow.
// node --expose-gc node_modules/atma/index.js test benchmarks/WethLive.spec.ts --config='settings.base=./' --TEST
import { File } from 'atma-io';
import { UTest } from 'atma-utest';
import { createHash } from 'crypto';
import { EthWeb3Client } from 'dequanto/clients/EthWeb3Client';
import { WETH } from 'dequanto/prebuilt/weth/WETH/WETH';
import { EventsIndexer } from 'dequanto/indexer/EventsIndexer';
import { $promise } from 'dequanto/utils/$promise';

const mode = process.env.WETH_MODE;
// Finalized Ethereum blocks, 2026-11-27 through 2026-12-27 at 12:38:47 UTC.
const start = 26_506_594;
const end = 26_721_717;
const directory = process.env.WETH_DIRECTORY ?? `file:///K:/logs/dequanto-weth-${start}-${end}/`;
const blockRangeLimits = { initialBlocks: 500, targetResults: 25_000, maxBlocks: 5_000 };
const fromBlock = start;
const toBlock = end;
const offline = mode?.startsWith('warm') || mode === 'slow';
const concurrency = Number(mode?.split('-')[1] ?? 3);
const rpc = process.env.ETHEREUM_RPC;

UTest.create({
    $config: { timeout: 86_400_000 },
    async 'WETH mainnet historical stream'() {
        if (!mode) {
            return;
        }
        const original = globalThis.fetch;
        const stats = { requests: 0, rateLimits: 0, failed: 0, retries: 0, lastCode: 0, rpcMs: 0, firstRequestMs: 0 };
        const ranges = new Set<string>();
        // Keep the actual endpoint out of client diagnostics and prevent warm runs from reaching RPC.
        globalThis.fetch = async (url, init) => {
            if (offline || !rpc || String(url) !== 'https://benchmark.invalid') {
                throw new Error('RPC disabled');
            }
            const request = JSON.parse(String(init.body));
            if (request.method !== 'eth_getLogs') {
                throw new Error('Unexpected RPC method');
            }
            const { fromBlock, toBlock } = request.params[0];
            if (stats.requests === 0) {
                stats.firstRequestMs = Math.round(performance.now() - started);
            }
            const key = fromBlock + '-' + toBlock;
            if (ranges.has(key)) {
                stats.retries++;
            }
            ranges.add(key);
            stats.requests++;
            const sent = performance.now();
            try {
                const response = await original(rpc, init);
                const read = response.json.bind(response);
                response.json = async () => {
                    const data = await read();
                    stats.rpcMs += Math.round(performance.now() - sent);
                    if (data.error || !response.ok) {
                        stats.failed++;
                        stats.lastCode = data.error?.code ?? response.status;
                        if (response.status === 429 || /rate limit|too many requests/i.test(data.error?.message)) {
                            stats.rateLimits++;
                        }
                    }
                    return data;
                };
                return response;
            } catch {
                stats.failed++;
                throw new Error('Network request failed');
            }
        };
        const started = performance.now();
        try {
            await run(stats, started);
        } finally {
            globalThis.fetch = original;
        }
    }
});

async function run(stats, started: number) {
    const client = new EthWeb3Client({ endpoints: [{ url: 'https://benchmark.invalid', timeout: 60_000 }] });
    const contract = new WETH(undefined, client, null);
    const db = new EventsIndexer(contract, { fs: { directory, blocksPerFile: 50 } });
    const digest = createHash('sha256');
    const events = {};
    let count = 0;
    let previous = -1;
    let pages = 0;
    let loaded = 0;
    let completed = 0;
    let firstMs: number;
    let infos = { cached: 0, fetched: 0 };
    global.gc?.();
    const before = process.memoryUsage();
    let peakHeap = before.heapUsed;
    let peakRss = before.rss;
    const mib = (bytes: number) => +(bytes / 1_048_576).toFixed(1);
    function sample() {
        const { heapUsed, rss } = process.memoryUsage();
        peakHeap = Math.max(peakHeap, heapUsed);
        peakRss = Math.max(peakRss, rss);
    }
    function snapshot() {
        const ms = Math.round(performance.now() - started);
        return { mode, fromBlock, toBlock, pages, count, loaded, completed, firstMs, ms, infos, ...stats,
            eventsPerSecond: Math.round(count * 1_000 / Math.max(1, ms)),
            peakHeapMiB: mib(peakHeap), peakRssMiB: mib(peakRss), heapMiB: mib(process.memoryUsage().heapUsed) };
    }
    const timer = setInterval(sample, 250);
    const progress = setInterval(() => console.log('WETH_PROGRESS ' + JSON.stringify(snapshot())), 30_000);
    try {
        for await (const page of db.getPastLogsStream('*', {
            fromBlock, toBlock, blockRangeLimits, storage: { concurrency }
        })) {
            firstMs ??= Math.round(performance.now() - started);
            if (page.blocks.loaded < loaded || completed > 0) {
                throw new Error('Invalid progress');
            }
            pages++;
            loaded = page.blocks.loaded;
            infos = page.infos;
            completed += Number(page.completed);
            for (const log of page.logs) {
                if (log.id <= previous || log.blockNumber < fromBlock || log.blockNumber > toBlock) {
                    throw new Error('Duplicate or unordered log at ' + log.id);
                }
                previous = log.id;
                events[log.event] = (events[log.event] ?? 0) + 1;
                digest.update(log.id + '/' + log.transactionHash + '/' + log.topic0 + '\n');
                count++;
            }
            sample();
            if (pages === 1 || pages === 10) {
                console.log('WETH_PROGRESS ' + JSON.stringify(snapshot()));
            }
            if (mode === 'slow') {
                await $promise.wait(10);
            }
        }
        if (completed !== 1 || loaded !== toBlock - fromBlock + 1 || infos.cached + infos.fetched !== count || !count) {
            throw new Error('Incomplete results');
        }
        const result = snapshot();
        global.gc?.();
        const after = process.memoryUsage();
        const report = { ...result, blockRangeLimits, events, digest: digest.digest('hex'),
            retainedHeapMiB: mib(after.heapUsed - before.heapUsed), retainedRssMiB: mib(after.rss - before.rss) };
        await File.writeAsync(directory + mode + '.json', report);
        console.log('WETH_RESULT ' + JSON.stringify(report));
        eq_(completed, 1);
    } catch (error) {
        console.log('WETH_FAILED ' + JSON.stringify({ ...snapshot(), name: error.name, code: Number(error.code), location: error.stack?.match(/\w+\.ts:\d+:\d+/g)?.slice(0, 5) }));
        throw new Error('WETH benchmark failed');
    } finally {
        clearInterval(timer);
        clearInterval(progress);
    }
}
