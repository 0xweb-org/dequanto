import { UTest } from 'atma-utest';
import { $abi } from 'dequanto/abi/$abi';
import { TAbiItem } from 'dequanto/types/TAbi';

const transfer: TAbiItem = {
    type: 'function',
    name: 'transfer',
    inputs: [{ type: 'address' }, { type: 'uint256' }],
};

UTest.create({
    'extract selector from calldata'() {
        const data = $abi.encodeCall(transfer, ['0x0000000000000000000000000000000000000002', 5n]);
        eq_($abi.getSelectorFromData(data), '0xa9059cbb');
        eq_($abi.getSelectorFromData('0xA9059CBB'), '0xa9059cbb');

        const invalid = ['', '0x', '0x123456', 'a9059cbb', '0xa9059cbz', '0xa9059cbb0', '0xa9059cbbzz'];
        for (const data of invalid) {
            eq_($abi.getSelectorFromData(data), null);
        }
    },
    'compute selectors from JSON and human-readable ABI'() {
        eq_($abi.getSelectorFromAbi(transfer), '0xa9059cbb');
        eq_($abi.getSelectorFromAbi('transfer(address,uint256)'), '0xa9059cbb');
        eq_($abi.getSelectorFromAbi('function transfer(address to, uint amount) returns (bool)'), '0xa9059cbb');
        eq_($abi.getSelectorFromAbi({ type: 'function', name: 'totalSupply' }), '0x18160ddd');

        const tuple: TAbiItem = {
            type: 'function',
            name: 'foo',
            inputs: [{ type: 'tuple[2][]', components: [{ type: 'uint' }, { type: 'address' }] }],
        };
        eq_($abi.getSelectorFromAbi(tuple), $abi.getSelectorFromAbi('foo((uint256,address)[2][])'));
    },
    'compute error selectors and event topic hashes'() {
        eq_($abi.getSelectorFromAbi({ type: 'error', name: 'Error', inputs: [{ type: 'string' }] }), '0x08c379a0');
        eq_($abi.getSelectorFromAbi('error Error(string message)'), '0x08c379a0');
        const topic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
        eq_($abi.getSelectorFromAbi({
            type: 'event',
            name: 'Transfer',
            inputs: [{ type: 'address', indexed: true }, { type: 'address', indexed: true }, { type: 'uint256' }],
        }), topic);
        eq_($abi.getSelectorFromAbi('  event Transfer(address indexed from, address indexed to, uint value)'), topic);
    },
    'find function ABI by selector and calldata'() {
        const overload: TAbiItem = { type: 'function', name: 'transfer', inputs: [{ type: 'address' }] };
        const abi: TAbiItem[] = [
            { ...transfer, type: 'event' },
            { type: 'constructor' },
            { type: 'fallback' },
            { type: 'receive' },
            overload,
            transfer,
            { ...transfer, type: 'error' },
        ];
        eq_($abi.findAbiBySelector('0xA9059CBB', abi), transfer);
        eq_($abi.findAbiBySelector($abi.getSelectorFromAbi(overload), abi), overload);
        const data = $abi.encodeCall(transfer, ['0x0000000000000000000000000000000000000002', 5n]);
        eq_($abi.findAbiByData(data, abi), transfer);
        eq_($abi.findAbiByData('0xa9059cbb', abi), transfer);
        eq_($abi.findAbiByData('0x', abi), null);
        eq_($abi.findAbiBySelector(data, abi), null);
        eq_($abi.findAbiBySelector('0x12345678', abi), null);
        eq_($abi.findAbiBySelector('0xa9059cbb', []), null);
    },
    'find error selectors and event topics'() {
        const error: TAbiItem = { ...transfer, type: 'error' };
        const event: TAbiItem = {
            type: 'event', name: 'Transfer',
            inputs: [{ type: 'address', indexed: true }, { type: 'address', indexed: true }, { type: 'uint256' }]
        };
        const topic = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';
        const abi: TAbiItem[] = [{ type: 'constructor' }, { type: 'fallback' }, { type: 'receive' }, error, transfer, event];
        eq_($abi.findAbiBySelector('0xA9059CBB', abi), error);
        eq_($abi.findAbiByData('0xa9059cbb', abi), error);
        eq_($abi.findAbiBySelector(topic, abi), event);
        eq_($abi.findAbiBySelector(topic.toUpperCase(), abi), event);
        eq_($abi.findAbiBySelector(topic, [transfer, error]), null);
        eq_($abi.findAbiBySelector(topic.slice(0, 10), [event]), null);
        eq_($abi.findAbiBySelector(topic, [event, { ...event }]), event);
        for (const invalid of [null, '', '0x', topic.slice(0, -2), topic + '00', topic.slice(0, -1) + 'z', '0x' + '00'.repeat(32)]) {
            eq_($abi.findAbiBySelector(invalid, abi), null);
        }
    },
});
