import { UTest } from 'atma-utest';
import { ContractReader } from 'dequanto/contracts/ContractReader';
import { Web3Client } from 'dequanto/clients/Web3Client';
import { $abiCoder } from 'dequanto/abi/$abiCoder';
import { $abiParser } from 'dequanto/utils/$abiParser';
import { $promise } from 'dequanto/utils/$promise';
import { BlockDateResolver } from 'dequanto/blocks/BlockDateResolver';

const address = '0x0000000000000000000000000000000000000001';
const sender = '0x0000000000000000000000000000000000000002';
const methodAbi = 'function value() view returns (uint256)';

function fixture() {
    const calls: any[] = [];
    const blockRequests: number[][] = [];
    const client = Object.create(Web3Client.prototype) as Web3Client;
    Object.assign(client, {
        blockTimeAvg: 12_000,
        async getBlockNumberCached() {
            return 110;
        },
        async getBlocks(blocks: number[]) {
            blockRequests.push(blocks);
            return blocks.map(number => ({ number, timestamp: number * 12 }));
        },
        async batch(requests, options) {
            eq_(options?.allowErrors, true);
            calls.push(...requests);
            return requests.map(request => {
                eq_(request.method, 'eth_call');
                const block = Number(request.params[1]);
                if (block === 105) {
                    return { error: new Error('execution reverted'), request };
                }
                return $abiCoder.encode(['uint256'], [BigInt(block)]);
            });
        },
    });
    return { client, reader: new ContractReader(client), calls, blockRequests };
}

UTest.create({
    async 'resolves timestamp bounds with precedence and supports mixed bounds'() {
        const original = BlockDateResolver.prototype.getBlockNumberFor;
        const dates: number[] = [];
        BlockDateResolver.prototype.getBlockNumberFor = async function (date) {
            dates.push(date.getTime());
            return date.getTime() / 1_000 / 12;
        };
        try {
            for (const filter of [
                { fromTimestamp: 1_200, toTimestamp: 1_320, fromBlock: 1, toBlock: 2, interval: 60 },
                { fromTimestamp: 1_200, toBlock: 110, interval: 60 },
                { fromBlock: 100, toTimestamp: 1_320, interval: 60 },
                { fromTimestamp: 1_200, interval: 60 },
            ]) {
                const { reader } = fixture();
                const result = await reader.readTimelineAsync({ address, methodAbi, params: [], filter });
                deepEq_(result.map(point => point.block.number), [100, 105, 110]);
            }
            deepEq_(dates, [1_200_000, 1_320_000, 1_200_000, 1_320_000, 1_200_000]);
            const { reader, calls, blockRequests } = fixture();
            const { error } = await $promise.caught(reader.readTimelineAsync({
                address, methodAbi, params: [], filter: { fromTimestamp: 0, toTimestamp: 2_880, interval: 12 },
            }));
            eq_(error.message.includes('241 entries'), true);
            eq_(dates[dates.length - 2], 0);
            eq_(calls.length, 0);
            eq_(blockRequests.length, 0);
        } finally {
            BlockDateResolver.prototype.getBlockNumberFor = original;
        }
    },
    async 'rejects invalid timestamp bounds and propagates date lookup errors'() {
        const original = BlockDateResolver.prototype.getBlockNumberFor;
        const failure = new Error('Historical block unavailable');
        let lookups = 0;
        BlockDateResolver.prototype.getBlockNumberFor = async function () {
            lookups++;
            throw failure;
        };
        try {
            for (const filter of [
                { interval: 12 },
                { fromTimestamp: 1_201, toTimestamp: 1_200, interval: 12 },
                ...[0, -1, 1.5, NaN, Infinity].map(timestampSampleEvery => ({
                    fromTimestamp: 1_200, toTimestamp: 1_320, interval: 12, timestampSampleEvery,
                })),
                ...[-1, NaN, Infinity, Number.MAX_VALUE].flatMap(timestamp => [
                    { fromTimestamp: timestamp, toBlock: 110, interval: 12 },
                    { fromBlock: 100, toTimestamp: timestamp, interval: 12 },
                ]),
            ]) {
                const { reader, calls, blockRequests } = fixture();
                const { error } = await $promise.caught(reader.readTimelineAsync({ address, methodAbi, params: [], filter }));
                notEq_(error, null);
                eq_(calls.length, 0);
                eq_(blockRequests.length, 0);
            }
            eq_(lookups, 0);
            const { reader, calls } = fixture();
            const { error } = await $promise.caught(reader.readTimelineAsync({
                address, methodAbi, params: [], filter: { fromTimestamp: 1_200, toBlock: 110, interval: 12 },
            }));
            eq_(error, failure);
            eq_(calls.length, 0);
        } finally {
            BlockDateResolver.prototype.getBlockNumberFor = original;
        }
    },
    async 'reads inclusive historical values and retains individual RPC errors'() {
        const { reader, calls, blockRequests } = fixture();
        reader.withAddress(sender);
        const result = await reader.readTimelineAsync<bigint>({
            address, methodAbi, params: [], filter: { fromBlock: 100, interval: '1m' },
        });
        deepEq_(calls.map(call => Number(call.params[1])), [100, 105, 110]);
        eq_(calls.every(call => call.params[0].from === sender), true);
        deepEq_(blockRequests, [[100, 105, 110]]);
        deepEq_(result, [
            { block: { number: 100, timestamp: 1_200 }, value: 100n, error: null },
            { block: { number: 105, timestamp: 1_260 }, value: null, error: { message: 'execution reverted' } },
            { block: { number: 110, timestamp: 1_320 }, value: 110n, error: null },
        ]);
    },
    async 'handles small steps, large steps, equal bounds, and a final partial interval'() {
        for (const [from, to, interval, expected] of [
            [0, 2, 0.1, [0, 1, 2]],
            [100, 200, 3_600, [100, 200]],
            [100, 100, 60, [100]],
            [100, 112, 60, [100, 105, 110, 112]],
        ] as [number, number, number, number[]][]) {
            const { reader, calls } = fixture();
            reader.withAddress(sender);
            const result = await reader.readTimelineAsync({
                address, from: address, methodAbi: $abiParser.parseMethod(methodAbi), params: [],
                filter: { fromBlock: from, toBlock: to, interval },
            });
            deepEq_(result.map(point => point.block.number), expected);
            eq_(calls.every(call => call.params[0].from === address), true);
        }
    },
    async 'samples timestamps while reading every selected value'() {
        const { reader, calls, blockRequests } = fixture();
        const result = await reader.readTimelineAsync({
            address, methodAbi, params: [], filter: { fromBlock: 0, toBlock: 100, interval: 12 },
        });
        eq_(calls.length, 101);
        deepEq_(blockRequests[0], [0, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100]);
        eq_(result[51].block.timestamp, 612);
        eq_(result[51].value, 51n);
    },
    async 'honors exact and custom timestamp sampling'() {
        for (const timestampSampleEvery of [1, 5]) {
            const { reader, calls, blockRequests } = fixture();
            const result = await reader.readTimelineAsync({
                address, methodAbi, params: [],
                filter: { fromBlock: 0, toBlock: 20, interval: 12, timestampSampleEvery },
            });
            eq_(calls.length, 21);
            eq_(result.length, 21);
            deepEq_(blockRequests[0], timestampSampleEvery === 1
                ? Array.from({ length: 21 }, (_, i) => i)
                : [0, 5, 10, 15, 20]);
        }
    },
    async 'allows 240 entries and rejects larger ranges before submitting batches'() {
        const { reader } = fixture();
        const result = await reader.readTimelineAsync({
            address, methodAbi, params: [], filter: { fromBlock: 0, toBlock: 239, interval: 12 },
        });
        eq_(result.length, 240);
        eq_(result[239].block.number, 239);
        for (const filter of [
            { fromBlock: 0, toBlock: 240, interval: 12 },
            { fromBlock: 100, toBlock: 579, interval: 24 },
        ]) {
            const { reader, calls, blockRequests } = fixture();
            const { error } = await $promise.caught(reader.readTimelineAsync({ address, methodAbi, params: [], filter }));
            eq_(error.message, 'Timeline requires 241 entries; maximum is 240. Increase interval or narrow the block range.');
            eq_(calls.length, 0);
            eq_(blockRequests.length, 0);
        }
    },
    async 'rejects invalid inputs before submitting batches'() {
        for (const filter of [
            { fromBlock: -1, toBlock: 2, interval: 12 },
            { fromBlock: 3, toBlock: 2, interval: 12 },
            { fromBlock: 1.5, toBlock: 2, interval: 12 },
            { fromBlock: 0, toBlock: Infinity, interval: 12 },
            ...[0, -1, NaN, Infinity, '0s', 'invalid'].map(interval => ({ fromBlock: 0, toBlock: 2, interval })),
        ]) {
            const { reader, calls, blockRequests } = fixture();
            const { error } = await $promise.caught(reader.readTimelineAsync({ address, methodAbi, params: [], filter }));
            notEq_(error, null);
            eq_(calls.length, 0);
            eq_(blockRequests.length, 0);
        }
        for (const avg of [0, -1, NaN, Infinity]) {
            const { reader, client } = fixture();
            client.blockTimeAvg = avg;
            const { error } = await $promise.caught(reader.readTimelineAsync({
                address, methodAbi, params: [], filter: { fromBlock: 0, toBlock: 2, interval: 12 },
            }));
            eq_(error.message.includes('blockTimeAvg'), true);
        }
    },
    async 'preserves decoded structs with an error field and propagates transport failures'() {
        const { reader, client } = fixture();
        client.batch = async () => [$abiCoder.encode(['uint256', 'uint256'], [7n, 8n])];
        const result = await reader.readTimelineAsync({
            address, methodAbi: 'function value() view returns (uint256 error, uint256 request)',
            params: [], filter: { fromBlock: 1, toBlock: 1, interval: 12 },
        });
        deepEq_(result[0].value, { error: 7n, request: 8n });
        eq_(result[0].error, null);
        const failure = new Error('connection lost');
        client.batch = async () => {
            throw failure;
        };
        const { error } = await $promise.caught(reader.readTimelineAsync({
            address, methodAbi, params: [], filter: { fromBlock: 1, toBlock: 1, interval: 12 },
        }));
        eq_(error, failure);
    },
});
