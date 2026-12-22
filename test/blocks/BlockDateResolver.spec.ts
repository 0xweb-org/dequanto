import { UTest } from 'atma-utest';
import { BlockDateResolver } from 'dequanto/blocks/BlockDateResolver';
import type { Web3Client } from 'dequanto/clients/Web3Client';
import { $promise } from 'dequanto/utils/$promise';

UTest.create({
    async 'samples sorted distinct blocks and interpolates by block distance'() {
        const resolver = new BlockDateResolver({
            async getBlocks(blocks) {
                deepEq_(blocks, [10, 20, 40]);
                return [{ timestamp: 100 }, { timestamp: 131 }, { timestamp: 171 }];
            }
        } as Web3Client);
        const blocks = [40, 11, 10, 15, 20, 21, 30, 11];
        const result = await resolver.getTimestamps(blocks, { sampleEvery: 3 });
        deepEq_(result.map(x => x.number), blocks);
        deepEq_(result.map(x => x.timestamp), [171, 103, 100, 116, 131, 133, 151, 103]);
    },
    async 'exact reads remain the default and preserve duplicates'() {
        const resolver = new BlockDateResolver({
            async getBlocks(blocks) {
                deepEq_(blocks, [1, 2, 3]);
                return [{ timestamp: 10 }, { timestamp: 27 }, { timestamp: 30 }];
            }
        } as Web3Client);
        deepEq_(await resolver.getTimestamps([3, 2, 1, 2]), [
            { number: 3, timestamp: 30 }, { number: 2, timestamp: 27 },
            { number: 1, timestamp: 10 }, { number: 2, timestamp: 27 },
        ]);
    },
    async 'large sampling intervals retain endpoints and handle a single distinct block'() {
        const requests: number[][] = [];
        const resolver = new BlockDateResolver({
            async getBlocks(blocks) {
                requests.push(blocks);
                return blocks.map(block => ({ timestamp: block * 12 }));
            }
        } as Web3Client);
        deepEq_(await resolver.getTimestamps([], { sampleEvery: 5 }), []);
        deepEq_(requests, []);
        deepEq_(await resolver.getTimestamps([2, 2], { sampleEvery: 5 }), [
            { number: 2, timestamp: 24 }, { number: 2, timestamp: 24 },
        ]);
        deepEq_((await resolver.getTimestamps([1, 2, 3], { sampleEvery: 5 })).map(x => x.timestamp), [12, 24, 36]);
        deepEq_(requests, [[2], [1, 3]]);
    },
    async 'rejects invalid sampling intervals and missing anchors'() {
        const resolver = new BlockDateResolver({
            async getBlocks() {
                return [null];
            }
        } as Web3Client);
        for (const sampleEvery of [0, -1, 1.5, NaN, Infinity]) {
            const { error } = await $promise.caught(resolver.getTimestamps([1], { sampleEvery }));
            eq_(error.message, 'sampleEvery must be a positive safe integer');
        }
        const { error } = await $promise.caught(resolver.getTimestamps([1, 2], { sampleEvery: 5 }));
        eq_(error.message, 'Block was not loaded: 1');
    },
});
