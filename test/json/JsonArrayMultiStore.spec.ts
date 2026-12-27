import { UTest } from 'atma-utest';
import { Directory, File } from 'atma-io';
import { class_Dfr } from 'atma-utils';
import assert from 'assert';
import { JsonArrayMultiStore } from 'dequanto/json/JsonArrayMultiStore';
import { JsonStoreFs } from 'dequanto/json/JsonStoreFs';
import { FsEventsIndexerStore } from 'dequanto/indexer/storage/FsEventsIndexerStore';

const path = './test/tmp/partition-stream/';
function store(groupSize = 10) {
    return new JsonArrayMultiStore<{ id: number }>({
        path, groupSize, key: x => x.id, groupKey: x => x.id, compare: (a, b) => a.id - b.id,
    });
}

UTest.create({
    async $before() {
        if (await Directory.existsAsync(path)) {
            await Directory.removeAsync(path);
        }
        await store().upsertMany([9, 0, 5, 15, 10, 29, 20, 30, 40].map(id => ({ id })));
    },
    async $after() {
        await Directory.removeAsync(path);
    },
    async 'half-open ranges are sorted before splitting and never populate mutable stores'() {
        const db = store();
        for (let i = 0; i < 3; i++) {
            const pages = [];
            for await (const items of db.fetchStream({ groupKey: { from: 5, to: 29 } }, { batchSize: 1 })) {
                pages.push(items.map(x => x.id));
            }
            deepEq_(pages, [[5], [9], [10], [15], [20]]);
            eq_((db as any).stores.size, 0);
        }
        deepEq_(await db.fetch({ groupKey: { from: 30, to: 40 } }), [{ id: 30 }]);
        const [live] = await db.fetch({ groupKey: { from: 30, to: 40 } });
        live.id = 31;
        const page = await db.fetchStream({ groupKey: { from: 30, to: 40 } }).next();
        deepEq_(page.value, [{ id: 31 }]);
        await assert.rejects(db.fetchStream({}, { concurrency: 0 }).next(), /concurrency/);
        await assert.rejects(db.fetchStream({}, { batchSize: 0 }).next(), /batchSize/);
    },
    async 'streaming sees newly created rows during a pending flush'() {
        const db = store();
        const writing = new class_Dfr<void>();
        const release = new class_Dfr<void>();
        const original = JsonStoreFs.prototype.write;
        JsonStoreFs.prototype.write = function (data) {
            writing.resolve();
            return release.then(() => original.call(this, data));
        };
        const pending = db.upsertMany([{ id: 75 }]);
        try {
            await writing;
            const stream = db.fetchStream({ groupKey: { from: 70, to: 80 } });
            deepEq_((await stream.next()).value, [{ id: 75 }]);
            await stream.return(undefined);
        } finally {
            JsonStoreFs.prototype.write = original;
            release.resolve();
            await pending;
        }
        eq_((db as any).stores.size, 0);
    },
    async 'reverse completion stays ordered and pausing bounds the prefetch window'() {
        const original = JsonStoreFs.prototype.readSnapshot;
        const first = new class_Dfr<void>();
        const second = new class_Dfr<void>();
        const reads = [];
        JsonStoreFs.prototype.readSnapshot = async function () {
            reads.push(this.path);
            if (this.path.endsWith('/0-10.json')) {
                await first;
            }
            const result = await original.call(this);
            second.resolve();
            return result;
        };
        try {
            const stream = store().fetchStream({}, { concurrency: 2 });
            const pending = stream.next();
            await second;
            eq_(reads.length, 2);
            first.resolve();
            deepEq_((await pending).value, [{ id: 0 }, { id: 5 }, { id: 9 }]);
            eq_(reads.length, 2);
            deepEq_((await stream.next()).value, [{ id: 10 }, { id: 15 }]);
            await stream.return(undefined);
            eq_(reads.length, 3);
        } finally {
            first.resolve();
            JsonStoreFs.prototype.readSnapshot = original;
        }
    },
    async 'writes retain the original width even when the first partition starts at zero'() {
        const db = store(100);
        await db.upsertMany([{ id: 57 }]);
        eq_(await File.existsAsync(path + '50-60.json'), true);
        eq_(await File.existsAsync(path + '0-100.json'), false);
        eq_((db as any).stores.size, 0);
        await db.removeMany([{ id: 57 }]);
        deepEq_(await db.fetch({ groupKey: { from: 50, to: 60 } }), []);
    },
    async 'new partitions use seconds and milliseconds or an explicit block count'() {
        const contract = { abi: [], client: { blockTimeAvg: 12_000 } } as any;
        for (const [options, width] of [
            [{}, 50],
            [{ rangeSeconds: 604_800 }, 50_400],
            [{ rangeSeconds: 1 }, 1],
            [{ blocksPerFile: 7, rangeSeconds: 60 }, 7],
        ] as const) {
            const directory = path + width + '/';
            const db = new FsEventsIndexerStore(contract, { fs: { ...options, path: directory } });
            await db.upsertMany([{ id: 0, blockNumber: 0, event: '<unknown>' } as any]);
            eq_(await File.existsAsync(directory + '0-' + width + '.json'), true);
        }
    },
    async 'prefetched parse failures propagate in file order'() {
        // Deliberately write invalid JSON to exercise the read error path.
        await File.writeAsync(path + '60-70.json', '[', { skipHooks: true, cached: false });
        const stream = store().fetchStream({ groupKey: { from: 40 } });
        deepEq_((await stream.next()).value, [{ id: 40 }]);
        await assert.rejects(stream.next(), SyntaxError);
    },
});
