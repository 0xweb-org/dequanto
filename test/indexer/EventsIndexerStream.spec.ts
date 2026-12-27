import { UTest } from 'atma-utest';
import { EventsIndexer } from 'dequanto/indexer/EventsIndexer';
import { $promise } from 'dequanto/utils/$promise';

UTest.create({
    async 'rejects the pending next call before or between pages'() {
        for (let pages of [0, 1]) {
            let failure = new Error('RPC failed');
            let stream = createStream(async progress => {
                if (pages === 1) {
                    await progress(false);
                }
                throw failure;
            });
            if (pages === 1) {
                eq_((await stream.next()).done, false);
            }
            let { error } = await $promise.caught(stream.next());
            eq_(error, failure);
            eq_((await stream.next()).done, true);
        }
    },

    async 'propagates final metadata failures after the completed page'() {
        let failure = new Error('Metadata write failed');
        let stream = createStream(progress => progress(true), async () => {
            throw failure;
        });
        let page = await stream.next();
        eq_(page.value.completed, true);
        let { error } = await $promise.caught(stream.next());
        eq_(error, failure);
    },

    async 'breaking early releases the producer without fetching another page'() {
        let stopped = false;
        let advanced = false;
        let stream = createStream(async progress => {
            try {
                await progress(false);
                advanced = true;
                await progress(true);
            } finally {
                stopped = true;
            }
        });
        for await (let page of stream) {
            eq_(page.completed, false);
            eq_(stopped, false);
            break;
        }
        eq_(stopped, true);
        eq_(advanced, false);
    },

    async 'reports completion once when the producer returns without emitting a page'() {
        let stream = createStream(async () => {});
        const page = await stream.next();
        eq_(page.value.completed, true);
        deepEq_(page.value.blocks, { total: 3, loaded: 3 });
        deepEq_(page.value.logs, []);
        eq_((await stream.next()).done, true);
    }
});

function createStream(
    produce: (progress: (completed: boolean) => Promise<void>) => Promise<void>,
    saveMeta: () => Promise<any[]> = async () => []
) {
    let contract = {
        client: { platform: 'hardhat' },
        getPastLogs(events, options) {
            return produce(completed => options.onProgress({ logs: [], latestBlock: 1, completed }));
        }
    };
    let indexer = new EventsIndexer(contract as any, {
        initialBlockNumber: 0,
        store: { fetch: async () => [] } as any,
        storeMeta: {
            fetch: async () => [],
            upsertMany: saveMeta,
            removeMany: async () => {}
        }
    });
    return indexer.getPastLogsStream('*', { toBlock: 2 });
}
