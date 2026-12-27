import { UTest } from 'atma-utest';
import assert from 'assert';
import { $abi } from 'dequanto/abi/$abi';
import { $abiCoder } from 'dequanto/abi/$abiCoder';
import { ContractBase } from 'dequanto/contracts/ContractBase';
import { TEth } from 'dequanto/models/TEth';
import { TAbiItem } from 'dequanto/types/TAbi';

const from: TEth.Address = '0x0000000000000000000000000000000000000011';
const to: TEth.Address = '0x0000000000000000000000000000000000000022';
const erc20: TAbiItem = {
    type: 'event', name: 'Transfer', inputs: [
        { name: 'from', type: 'address', indexed: true },
        { name: 'to', type: 'address', indexed: true },
        { name: 'amount', type: 'uint256', indexed: false },
    ],
};
const erc721: TAbiItem = {
    ...erc20,
    inputs: [...erc20.inputs.slice(0, 2), { name: 'tokenId', type: 'uint256', indexed: true }],
};
const transfer = {
    address: from, blockNumber: 42, logIndex: 7, transactionHash: '0x1234',
    topics: [$abi.getSelectorFromAbi(erc20), $abi.encode('address', from), $abi.encode('address', to)],
    data: $abi.encode('uint256', 123n),
} as TEth.Log;
const nftTransfer: TEth.Log = {
    ...transfer, topics: [...transfer.topics, transfer.data], data: '0x',
};

UTest.create({
    'preserves RPC block timestamps on decoded and unknown events'() {
        const log = { ...transfer, blockTimestamp: 1_700_000_000 };
        assert.strictEqual($abi.decodeLog(log, [erc20]).blockTimestamp, log.blockTimestamp);
        assert.strictEqual($abi.decodeLog(log, []).blockTimestamp, log.blockTimestamp);
    },
    async 'routes pages and final logs through the same topic-specific ABI arrays'() {
        const other: TAbiItem = { type: 'event', name: 'Other', inputs: [] };
        const unknown = { ...transfer, topics: [] };
        const topic = transfer.topics[0].toUpperCase().replace('0X', '0x') as TEth.Hex;
        const logs = [{ ...transfer, topics: [topic, ...transfer.topics.slice(1)] }, nftTransfer, unknown];
        const candidates: TAbiItem[][] = [];
        class Fixture extends ContractBase {
            Types: any;
            abi = [erc20, other, erc721];
            protected $decodeLog(log: TEth.Log, abis: TAbiItem[]) {
                candidates.push(abis);
                return super.$decodeLog(log, abis);
            }
        }
        const client = {
            async getPastLogs(filters, options) {
                await options.onProgress({ paged: logs });
                return options.streamed ? undefined : logs;
            },
        };
        const contract = new Fixture(null, client as any, null);
        let page;
        const result = await contract.$getPastLogsParsed(['*'], {
            onProgress(info) {
                page = info.paged;
            },
        });
        deepEq_(result, page);
        eq_(result[0].topic0, topic);
        eq_(result[1].params.tokenId, 123n);
        eq_(result[2].event, '<unknown>');
        eq_(result[2].log, unknown);
        deepEq_(candidates[0], [erc20, erc721]);
        deepEq_(candidates[2], []);
        assert.strictEqual(candidates[0], candidates[1]);
        assert.strictEqual(candidates[0], candidates[3]);

        candidates.length = 0;
        await contract.$getPastLogsParsed(erc721, { streamed: true, onProgress() {} });
        deepEq_(candidates[0], [erc721]);
        candidates.length = 0;
        await contract.$getPastLogsParsed('Other');
        deepEq_(candidates[0], []);
    },
    'shares the candidate index across lookup and decoding only for the same ABI array'() {
        let reads = 0;
        const other: TAbiItem = {
            type: 'event', inputs: [],
            get name() {
                reads++;
                return 'Other';
            },
        };
        const abis = [other, erc20];
        eq_($abi.findAbiForLog(transfer, abis), erc20);
        const initial = reads;
        assert.ok(initial > 0);
        eq_($abi.decodeLog(transfer, abis).params.amount, 123n);
        eq_(reads, initial);

        const renamed = { ...erc20, inputs: erc20.inputs.map(x => ({ ...x, name: x.name + '_' })) };
        deepEq_($abi.decodeLog(transfer, [renamed]).params, { from_: from, to_: to, amount_: 123n });
        abis.push(erc721);
        eq_($abi.findAbiForLog(nftTransfer, abis), erc721);
    },
    'selects exact ERC20 and ERC721 layouts in either order'() {
        for (const abis of [[erc20, erc721], [erc721, erc20]]) {
            eq_($abi.findAbiForLog(transfer, abis), erc20);
            eq_($abi.findAbiForLog(nftTransfer, abis), erc721);
            deepEq_($abi.decodeLog(transfer, abis).params, { from, to, amount: 123n });
            deepEq_($abi.decodeLog(nftTransfer, abis).params, { from, to, tokenId: 123n });
            deepEq_($abi.decodeLog(nftTransfer, abis).arguments.map(x => x.indexed), [true, true, true]);
        }
    },
    'moves only trailing indexed arguments into data without mutating the ABI'() {
        const abi: TAbiItem = { ...erc721, inputs: erc721.inputs.map(input => Object.freeze({ ...input })) };
        Object.freeze(abi.inputs);
        Object.freeze(abi);
        eq_($abi.findAbiForLog(transfer, [abi]), abi);
        for (const supplied of [abi, [abi], 'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId)']) {
            const decoded = $abi.decodeLog(transfer, supplied);
            deepEq_(decoded.params, { from, to, tokenId: 123n });
            deepEq_(decoded.arguments.map(x => x.indexed), [true, true, false]);
        }
        const fewerTopics = { ...transfer, topics: transfer.topics.slice(0, 2), data: $abi.encode(['address', 'uint256'], [to, 123n]) };
        deepEq_($abi.decodeLog(fewerTopics, abi).arguments.map(x => x.indexed), [true, false, false]);
        deepEq_(abi.inputs.map(x => x.indexed), [true, true, true]);
    },
    'rejects malformed, truncated and excess data in exact and fallback layouts'() {
        for (const data of ['0x', '0x01', transfer.data.slice(0, -2), transfer.data + '00'.repeat(32), '0x' + 'zz'.repeat(32)]) {
            const log = { ...transfer, data } as TEth.Log;
            assert.throws(() => $abi.decodeLog(log, erc20));
            assert.throws(() => $abi.decodeLog(log, erc721));
            assert.throws(() => $abi.findAbiForLog(log, [erc721, erc20]));
            assert.throws(() => $abi.decodeLog(log, [erc721, erc20]));
        }
        assert.throws(() => $abi.decodeLog({ ...nftTransfer, data: transfer.data }, erc721));
        assert.throws(() => $abi.decodeLog(nftTransfer, erc20));
        assert.throws(() => $abi.decodeLog({ ...transfer, topics: [transfer.topics[0], '0x12', transfer.topics[2]] }, erc20));
    },
    'reports ambiguous exact layouts instead of choosing array order'() {
        const left: TAbiItem = { type: 'event', name: 'Pair', inputs: [
            { name: 'a', type: 'uint256', indexed: true },
            { name: 'b', type: 'uint256', indexed: false },
        ] };
        const right: TAbiItem = { ...left, inputs: left.inputs.map(x => ({ ...x, indexed: !x.indexed })) };
        const log = { ...transfer, topics: [$abi.getSelectorFromAbi(left), $abi.encode('uint256', 1n)], data: $abi.encode('uint256', 2n) };
        for (const abis of [[left, right], [right, left]]) {
            assert.throws(() => $abi.findAbiForLog(log, abis), /Ambiguous/);
            assert.throws(() => $abi.decodeLog(log, abis), /Ambiguous/);
        }
        eq_($abi.findAbiForLog(log, [left, { ...left }]), left);
    },
    'reports ambiguous fallback layouts and prefers any valid exact layout'() {
        const first: TAbiItem = { type: 'event', name: 'Triple', inputs: [
            { type: 'uint256', indexed: true },
            { type: 'uint256', indexed: false },
            { type: 'uint256', indexed: true },
        ] };
        const second: TAbiItem = { ...first, inputs: first.inputs.map((x, i) => ({ ...x, indexed: i > 0 })) };
        const exact: TAbiItem = { ...first, inputs: first.inputs.map((x, i) => ({ ...x, indexed: i === 2 })) };
        const log = { ...transfer, topics: [$abi.getSelectorFromAbi(first), $abi.encode('uint256', 1n)], data: $abi.encode(['uint256', 'uint256'], [2n, 3n]) };
        for (const abis of [[first, second], [second, first]]) {
            assert.throws(() => $abi.findAbiForLog(log, abis), /Ambiguous/);
            eq_($abi.findAbiForLog(log, [...abis, exact]), exact);
        }
    },
    'skips exact candidates whose data does not decode and then tries fallback'() {
        const bad: TAbiItem = { ...erc20, inputs: erc20.inputs.map((x, i) => ({ ...x, indexed: i !== 0 })) };
        const log = { ...transfer, data: $abi.encode('uint256', 1n << 200n) };
        for (const abis of [[bad, erc721], [erc721, bad]]) {
            eq_($abi.findAbiForLog(log, abis), erc721);
            // Same topic and count, but this payload validates the exact layout.
            eq_($abi.findAbiForLog(transfer, abis), bad);
            eq_($abi.decodeLog(log, abis).params.tokenId, 1n << 200n);
            assert.throws(() => $abi.decodeLog({ ...log, data: '0x' }, abis), /No event ABI layout/);
        }
    },
    'does not try removing an earlier indexed argument'() {
        const abi: TAbiItem = { type: 'event', name: 'Mixed', inputs: [
            { name: 'a', type: 'address', indexed: true },
            { name: 'b', type: 'uint256', indexed: true },
        ] };
        const log = { ...transfer, topics: [$abi.getSelectorFromAbi(abi), $abi.encode('uint256', 1n << 200n)], data: $abi.encode('address', from) };
        assert.throws(() => $abi.decodeLog(log, abi));
        assert.throws(() => $abi.findAbiForLog(log, [abi]));
    },
    'handles explicit anonymous events without a signature topic'() {
        const abi = { ...erc721, anonymous: true };
        const exact = { ...nftTransfer, topics: nftTransfer.topics.slice(1) };
        const fallback = { ...transfer, topics: transfer.topics.slice(1) };
        deepEq_($abi.decodeLog(exact, abi).params, { from, to, tokenId: 123n });
        deepEq_($abi.decodeLog(fallback, abi).arguments.map(x => x.indexed), [true, true, false]);
        deepEq_($abi.decodeLog(exact, 'event Transfer(address indexed from, address indexed to, uint256 indexed tokenId) anonymous').params, { from, to, tokenId: 123n });
        const allData = { ...transfer, topics: [], data: $abi.encode(abi.inputs, [from, to, 123n]) };
        deepEq_($abi.decodeLog(allData, abi).arguments.map(x => x.indexed), [false, false, false]);
        eq_($abi.findAbiForLog(exact, [abi]), null);
    },
    'keeps indexed references hashed during fallback'() {
        for (const type of ['string', 'bytes', 'uint256[]', 'uint256[2]', 'tuple']) {
            const abi: TAbiItem = { type: 'event', name: 'Reference', inputs: [
                { name: 'reference', type, components: type === 'tuple' ? [{ type: 'uint256' }] : undefined, indexed: true },
                { name: 'value', type: 'uint256', indexed: true },
            ] };
            const hash = `0x${'ab'.repeat(32)}` as TEth.Hex;
            const log = { ...transfer, topics: [$abi.getSelectorFromAbi(abi), hash] };
            deepEq_($abi.decodeLog(log, [abi]).params, { reference: hash, value: 123n });
        }
    },
    'matches the ABI coder for primitive topics and multi-word data'() {
        const inputs = ['address', 'uint256', 'bool', 'bytes32'].map(type => ({ type, name: type }));
        const address = '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2';
        const hash = '0x' + 'ab'.repeat(32);
        for (const values of [[address, 0n, false, hash], [address, (1n << 256n) - 1n, true, hash]]) {
            const data = $abiCoder.encode(inputs, values);
            const expected = $abiCoder.decode(inputs, data);
            const abi: TAbiItem = { type: 'event', name: 'Words', inputs };
            const topic = $abi.getSelectorFromAbi(abi);
            const log = { ...transfer, topics: [topic], data: ('0x' + data.slice(2).toUpperCase()) as TEth.Hex };
            deepEq_($abi.decodeLog(log, [abi]).arguments.map(x => x.value), expected);

            const indexed = { ...abi, anonymous: true, inputs: inputs.map(x => ({ ...x, indexed: true })) };
            const topics = inputs.map((input, i) => $abiCoder.encode([input], [values[i]]));
            deepEq_($abi.decodeLog({ ...log, topics, data: '0x' }, indexed).arguments.map(x => x.value), expected);
        }
    },
    'rejects non-canonical primitive words including cached addresses with invalid padding'() {
        const invalid = [
            { type: 'address', value: (1n << 160n) + BigInt(from) },
            { type: 'bool', value: 2n },
            { type: 'bool', value: (1n << 255n) + 1n },
        ];
        $abi.decodeLog(transfer, erc20);
        for (const { type, value } of invalid) {
            const abi: TAbiItem = { type: 'event', name: 'Word', inputs: [{ name: 'value', type, indexed: true }] };
            const topic = $abi.getSelectorFromAbi(abi);
            const word = $abi.encode('uint256', value);
            assert.throws(() => $abi.decodeLog({ ...transfer, topics: [topic, word], data: '0x' }, [abi]));
            assert.throws(() => $abi.decodeLog({ ...transfer, topics: [topic], data: word }, [abi]));
        }
    },
    'rejects invalid dynamic offsets and padding'() {
        const abi: TAbiItem = { type: 'event', name: 'Message', inputs: [{ name: 'text', type: 'string', indexed: false }] };
        const data = $abi.encode(['string'], ['hello']);
        const log = { ...transfer, topics: [$abi.getSelectorFromAbi(abi)], data };
        eq_($abi.decodeLog(log, abi).params.text, 'hello');
        assert.throws(() => $abi.decodeLog({ ...log, data: data.slice(0, -2) + '01' as TEth.Hex }, abi));
        assert.throws(() => $abi.decodeLog({ ...log, data: $abi.encode('uint256', 4_096n) + data.slice(66) as TEth.Hex }, abi));
    },
    'returns null for unknown signatures and handles empty events'() {
        eq_($abi.findAbiForLog(transfer, []), null);
        const unknown = $abi.decodeLog(transfer, []);
        assert.strictEqual(unknown.log, transfer);
        assert.deepStrictEqual(unknown, {
            event: '<unknown>',
            id: 4_200_007,
            blockNumber: transfer.blockNumber,
            logIndex: transfer.logIndex,
            transactionHash: transfer.transactionHash,
            address: transfer.address,
            topic0: transfer.topics[0],
            arguments: null,
            params: null,
            log: transfer,
        });
        const abi: TAbiItem = { type: 'event', name: 'Empty' };
        const log = { ...transfer, topics: [$abi.getSelectorFromAbi(abi)], data: '0x' as TEth.Hex };
        eq_($abi.findAbiForLog(log, [abi]), abi);
        deepEq_($abi.decodeLog(log, abi).arguments, []);
    },
});
