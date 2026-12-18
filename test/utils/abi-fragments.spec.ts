import { UTest } from 'atma-utest';
import { Fragment, ParamType, StructFragment } from 'dequanto/abi/fragments';
import { $abiUtils } from 'dequanto/utils/$abiUtils';

UTest.create({
    'direct JSON preserves fragment fields and omitted defaults'() {
        const cases = [
            ['function foo(uint amount) returns (bool)', {
                type: 'function', name: 'foo', constant: false, payable: false,
                inputs: [{ type: 'uint256', name: 'amount' }], outputs: [{ type: 'bool', name: '' }]
            }],
            ['function foo() view', {
                type: 'function', name: 'foo', constant: true, stateMutability: 'view', payable: false,
                inputs: [], outputs: []
            }],
            [{ type: 'event', name: 'Changed', anonymous: true,
                inputs: [{ type: 'address', name: 'owner', indexed: true }, { type: 'uint', name: 'value' }] }, {
                type: 'event', anonymous: true, name: 'Changed',
                inputs: [{ type: 'address', name: 'owner', indexed: true }, { type: 'uint256', name: 'value' }]
            }],
            ['error Invalid(uint code)', {
                type: 'error', name: 'Invalid', inputs: [{ type: 'uint256', name: 'code' }]
            }],
            ['constructor(uint value)', {
                type: 'constructor', stateMutability: 'undefined', payable: false,
                inputs: [{ type: 'uint256', name: 'value' }]
            }],
            ['constructor() payable', {
                type: 'constructor', stateMutability: 'payable', payable: true, inputs: []
            }],
            ['fallback() payable', { type: 'fallback', stateMutability: 'payable' }],
            ['receive() payable', { type: 'receive', stateMutability: 'payable' }]
        ] as const;
        for (const [declaration, expected] of cases) {
            const fragment = Fragment.from(declaration);
            deepEq_(fragment.toJSON(), expected);
            eq_(fragment.format('json'), JSON.stringify(expected));
            eq_(JSON.stringify(fragment), JSON.stringify(expected));
        }
    },
    'nested tuple arrays produce fresh parameter objects'() {
        const param = ParamType.from('(uint amount,address owner)[2][] entries');
        const expected = {
            type: 'tuple[2][]', name: 'entries',
            components: [{ type: 'uint256', name: 'amount' }, { type: 'address', name: 'owner' }]
        };
        deepEq_(param.toJSON(), expected);
        eq_(param.format('json'), JSON.stringify(expected));
        const json = param.toJSON();
        (json.components[0] as { name: string }).name = 'changed';
        deepEq_(param.toJSON(), expected);
    },
    'parse bare signatures and custom colon returns'() {
        deepEq_($abiUtils.parseAbi('  foo((uint,address)[2][])  '),
            $abiUtils.parseAbi('function foo((uint,address)[2][])'));
        const abi = $abiUtils.parseAbi('foo() : uint256');
        eq_(abi.name, 'foo');
        eq_(abi.outputs[0].type, 'uint256');
    },
    'struct JSON remains unsupported'() {
        const fragment = StructFragment.from('struct Foo(uint value)');
        let error: Error;
        try {
            fragment.toJSON();
        } catch (caught) {
            error = caught;
        }
        eq_(error?.message, '@TODO');
    }
});
