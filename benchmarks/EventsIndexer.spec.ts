// node --expose-gc node_modules/atma/index.js test benchmarks/EventsIndexer.spec.ts --config='settings.base=./' --TEST
import { Directory, File } from 'atma-io';
import { UTest } from 'atma-utest';
import { JsonArrayMultiStore } from 'dequanto/json/JsonArrayMultiStore';

const files = Number(process.env.BENCH_FILES ?? 500);
const rows = 2_000;
const width = 50;
const path = './test/tmp/events-benchmark-' + process.pid + '/';

UTest.create({
    $config: { timeout: 600_000 },
    async 'compare eager and bounded storage reads'() {
        if (!global.gc) {
            throw new Error('Run with node --expose-gc');
        }
        try {
            await generate();
            for (const concurrency of [1, 3, 5, 0]) {
                await measure(concurrency);
            }
        } finally {
            await Directory.removeAsync(path);
        }
    }
});

async function generate() {
    for (let i = 0; i < files; i++) {
        const start = i * width;
        const events = Array.from({ length: rows }, (_, j) => ({
            id: (start + Math.floor(j * width / rows)) * 100_000 + j % (rows / width),
            event: 'Transfer',
            topic0: '0x' + 'ab'.repeat(32),
            params: { value: String(i * rows + j) },
        }));
        await File.writeAsync(path + start + '-' + (start + width) + '.json', events, { cached: false });
    }
}

async function measure(concurrency: number) {
    const store = new JsonArrayMultiStore<any>({
        path, groupSize: width, key: x => x.id, groupKey: x => x.blockNumber,
        map: x => {
            x.blockNumber = Math.floor(x.id / 100_000);
            x.params.value = BigInt(x.params.value);
            return x;
        }
    });
    global.gc();
    const before = process.memoryUsage();
    let heap = before.heapUsed;
    let rss = before.rss;
    function sample() {
        const memory = process.memoryUsage();
        heap = Math.max(heap, memory.heapUsed);
        rss = Math.max(rss, memory.rss);
    }
    const timer = setInterval(sample, 10);
    const start = performance.now();
    let count = 0;
    let firstMs: number;
    function consume(batch: any[]) {
        firstMs ??= performance.now() - start;
        count += batch.length;
        sample();
    }
    try {
        if (concurrency === 0) {
            consume(await store.fetch());
        } else {
            for await (const batch of store.fetchStream({}, { concurrency })) {
                consume(batch);
            }
        }
    } finally {
        clearInterval(timer);
    }
    const ms = performance.now() - start;
    global.gc();
    const after = process.memoryUsage();
    const mib = (bytes: number) => +(bytes / 1_048_576).toFixed(1);
    console.log(JSON.stringify({
        mode: concurrency || 'fetch', files, count, firstMs: Math.round(firstMs), ms: Math.round(ms),
        eventsPerSecond: Math.round(count * 1_000 / ms), peakHeapMiB: mib(heap), peakRssMiB: mib(rss),
        retainedHeapMiB: mib(after.heapUsed - before.heapUsed), retainedRssMiB: mib(after.rss - before.rss),
    }));
    eq_(count, files * rows);
    // Keep the store live through the post-GC sample.
    eq_(store.options.path, path);
}
