import { UTest } from 'atma-utest';
import { ClientDebugMethods } from 'dequanto/clients/debug/ClientDebugMethods';
import { Web3Client } from 'dequanto/clients/Web3Client';
import { $traces } from 'dequanto/utils/$traces';
import { $abiProvider } from 'dequanto/utils/$abiProvider';
import { $abiUtils } from 'dequanto/utils/$abiUtils';
import { $abiCoder } from 'dequanto/abi/$abiCoder';
import { $promise } from 'dequanto/utils/$promise';
import { TEth } from 'dequanto/models/TEth';

const hash = `0x${'ab'.repeat(32)}` as TEth.Hex;
const address = '0x0000000000000000000000000000000000000001';
const nested = '0x0000000000000000000000000000000000000002';
const abi = [$abiUtils.parseAbi('function echo(uint256 value) returns (uint256)')];
const input = `${$abiUtils.getMethodSignature(abi[0])}${$abiCoder.encode(['uint256'], [42n]).slice(2)}`;
const output = $abiCoder.encode(['uint256'], [43n]);
const word = (n: number) => n.toString(16).padStart(64, '0');

function fixture() {
    const requests = [];
    const state = {
        tx: { hash, blockHash: hash, blockNumber: 1, to: address, input },
        trace: {
            failed: false,
            returnValue: output.slice(2),
            structLogs: [
                { depth: 1, op: 'CALL', stack: [word(32), word(0), word(36), word(0), word(0), word(2), word(100_000)], memory: input.slice(2).padEnd(128, '0').match(/.{64}/g) },
                { depth: 2, op: 'RETURN', stack: [word(32), word(0)], memory: [output.slice(2)] },
                { depth: 1, op: 'STOP', stack: [], memory: [] },
            ],
        },
        error: null as any,
        callTracerError: null as any,
    };
    const rpc = {
        async eth_getTransactionByHash(value) {
            eq_(value, hash);
            return state.tx;
        },
        async request(request) {
            requests.push(request);
            if (request.params[1].tracer === 'callTracer' && state.callTracerError) {
                throw state.callTracerError;
            }
            if (state.error) {
                throw state.error;
            }
            return state.trace;
        },
    };
    const client = Object.create(Web3Client.prototype) as Web3Client;
    Object.assign(client, {
        platform: 'polygon',
        pool: { async call(fn) { return fn({ rpc }); } },
    });
    Object.defineProperty(client, 'debug', { value: new ClientDebugMethods(client, {}) });
    return { client, state, requests };
}

UTest.create({
    async 'serializes native gas usage including zero, failures and large values'() {
        const { client, state } = fixture();
        state.trace = {
            type: 'CALL', to: address, gasUsed: '0x20000000000001',
            calls: [
                { type: 'CALL', gasUsed: '0x0' },
                { type: 'CALL', gasUsed: '0x5208', error: 'execution reverted' },
                { type: 'CREATE', gasUsed: '0xc350' },
                { type: 'STATICCALL' },
            ],
        } as any;
        const result = await $traces.loadTransaction(client, { hash, getABI: async () => null });
        eq_(result.call.gasUsed, '9007199254740993');
        deepEq_(result.call.calls.map(call => call.gasUsed), ['0', '21000', '50000', null]);
        deepEq_(JSON.parse(JSON.stringify(result)), result);
    },
    async 'opcode gas includes descendants and terminal cost without counting forwarded gas twice'() {
        const { client, state } = fixture();
        const log = (depth: number, op: string, gas: number, gasCost: number) => ({
            depth, op, gas, gasCost, stack: [], memory: [],
        });
        state.trace = {
            gas: 25_000,
            structLogs: [
                log(1, 'CALL', 100_000, 80_000),
                log(2, 'CALL', 70_000, 60_000),
                log(3, 'REVERT', 50_000, 7),
                log(2, 'RETURN', 69_000, 3),
                log(1, 'STOP', 98_000, 0),
            ],
        } as any;
        const params = { hash, tracer: 'opcode' as const, getABI: async () => null };
        let result = await $traces.loadTransaction(client, params);
        eq_(result.call.gasUsed, '25000');
        eq_(result.call.calls[0].gasUsed, '1003');
        eq_(result.call.calls[0].calls[0].gasUsed, '7');
        delete (state.trace as any).gas;
        result = await $traces.loadTransaction(client, params);
        eq_(result.call.gasUsed, '2000');
        for (const end of [log(2, 'INVALID', 69_000, 0), { ...log(2, 'SSTORE', 69_000, 80_000), error: 'out of gas' }]) {
            state.trace.structLogs = [log(1, 'CALL', 100_000, 80_000), end, log(1, 'STOP', 20_000, 0)] as any;
            result = await $traces.loadTransaction(client, params);
            eq_(result.call.calls[0].gasUsed, '69000');
        }
        state.trace.structLogs = [log(1, 'CREATE', 100_000, 80_000), log(2, 'RETURN', 70_000, 0), log(1, 'STOP', 20_000, 0)] as any;
        result = await $traces.loadTransaction(client, params);
        eq_(result.call.calls[0].gasUsed, null);
    },
    async 'missing opcode gas remains unknown and zero remains zero'() {
        const { client, state } = fixture();
        const params = { hash, tracer: 'opcode' as const, getABI: async () => null };
        let result = await $traces.loadTransaction(client, params);
        eq_(result.call.gasUsed, null);
        eq_(result.call.calls[0].gasUsed, null);
        state.trace.structLogs = [{ depth: 1, op: 'STOP', gas: 10, gasCost: 0, stack: [], memory: [] }] as any;
        result = await $traces.loadTransaction(client, params);
        eq_(result.call.gasUsed, '0');
    },
    async 'auto prefers callTracer and preserves event ordering and decoding'() {
        for (const tracer of [undefined, 'auto'] as const) {
            const { client, state, requests } = fixture();
            const event = $abiUtils.parseAbi('event Number(uint256 value)');
            const log = (value: number, position: number | string) => ({
                address, position, topics: [$abiUtils.getMethodHash(event)],
                data: $abiCoder.encode(['uint256'], [value]),
            });
            state.trace = {
                type: 'CALL', to: address, input, output,
                logs: [log(1, '0x0'), log(3, 1), log(4, '0x1')],
                calls: [{ type: 'CALL', to: nested, input, output, logs: [log(2, 0)] }],
            } as any;
            const result = await $traces.loadTransaction(client, {
                hash, tracer, getABI: async () => ({ abi: [...abi, event] }),
            });
            const events = result.formatted.split('\n').filter(line => line.includes('event'));
            deepEq_(events.map(line => line.trim()), [1, 2, 3, 4].map(value => `event Number(value: ${value})`));
            eq_(result.call.method, 'echo');
            deepEq_(result.call.calls.map(entry => entry.type), ['EVENT', 'CALL', 'EVENT', 'EVENT']);
            deepEq_(result.call.calls.filter(entry => entry.type === 'EVENT').map(entry => entry.args), [{ value: '1' }, { value: '3' }, { value: '4' }]);
            deepEq_(result.call.calls[1].calls[0].args, { value: '2' });
            eq_(result.call.calls[1].calls[0].to, address);
            deepEq_(JSON.parse(JSON.stringify(result.call)), result.call);
            deepEq_(requests, [{ method: 'debug_traceTransaction', params: [hash, { tracer: 'callTracer', tracerConfig: { withLog: true } }] }]);
        }
    },
    async 'opcode events preserve raw payload and delegatecall emitter context'() {
        const { client, state } = fixture();
        const event = $abiUtils.parseAbi('event Number(uint256 indexed value)');
        const topic = $abiUtils.getTopicSignature(event);
        const log = (depth: number) => ({ depth, op: 'LOG2', stack: [word(42), topic.slice(2), word(0), word(0)], memory: [] });
        state.trace.structLogs = [
            log(1),
            { depth: 1, op: 'DELEGATECALL', stack: [word(0), word(0), word(0), word(0), word(2), word(100_000)], memory: [] },
            log(2),
            { depth: 2, op: 'STOP', stack: [], memory: [] },
            { depth: 1, op: 'STOP', stack: [], memory: [] },
        ];
        for (const known of [true, false]) {
            const result = await $traces.loadTransaction(client, {
                hash, tracer: 'opcode', getABI: async () => known ? { abi: [event] } : null,
            });
            deepEq_(result.call.calls.map(entry => entry.type), ['EVENT', 'DELEGATECALL']);
            for (const entry of [result.call.calls[0], result.call.calls[1].calls[0]]) {
                eq_(entry.type, 'EVENT');
                eq_(entry.to, address);
                deepEq_(entry.args, known ? { value: '42' } : null);
                deepEq_(entry.topics, [topic, `0x${word(42)}`]);
                eq_(entry.data, '0x');
                deepEq_(entry.calls, []);
            }
        }
    },
    async 'auto falls back only for explicit unsupported tracer errors'() {
        for (const message of [
            'Hardhat currently only supports the default tracer, so no tracer parameter should be passed.',
            'unknown tracer: callTracer',
            'callTracer is not supported',
        ]) {
            const { client, state, requests } = fixture();
            state.callTracerError = new Error(message);
            const result = await $traces.loadTransaction(client, { hash, getABI: async () => ({ abi }) });
            eq_(result.call.return, '43');
            eq_(requests.length, 2);
            eq_(requests[0].params[1].tracer, 'callTracer');
            eq_(requests[1].params[1].disableStack, false);
        }
    },
    async 'explicit callTracer never falls back and auto preserves fallback errors'() {
        const { client, state, requests } = fixture();
        state.callTracerError = new Error('Hardhat currently only supports the default tracer');
        let caught = await $promise.caught($traces.loadTransaction(client, { hash, tracer: 'callTracer' }));
        eq_(caught.error, state.callTracerError);
        eq_(requests.length, 1);
        state.error = new Error('opcode request timed out');
        caught = await $promise.caught($traces.loadTransaction(client, { hash }));
        eq_(caught.error, state.error);
        eq_(requests.length, 3);
    },
    async 'auto does not retry malformed successful responses or execution reverts'() {
        const { client, state, requests } = fixture();
        const caught = await $promise.caught($traces.loadTransaction(client, { hash }));
        eq_(caught.error.message.includes('native callTracer frames'), true);
        eq_(requests.length, 1);
        state.trace = { type: 'CALL', to: address, input, error: 'execution reverted' } as any;
        const result = await $traces.loadTransaction(client, { hash, getABI: async () => null });
        eq_(result.call.failed, true);
        eq_(requests.length, 2);
    },
    async 'callTracer shares ABI decoding, source network lookup and JSON serialization'() {
        const { client, state, requests } = fixture();
        state.trace = {
            type: 'CALL', to: address, input, output,
            calls: [{ type: 'DELEGATECALL', to: nested, input, output, value: '0x1' }],
        } as any;
        const original = $abiProvider.getAbi;
        const addresses = [];
        $abiProvider.getAbi = async (target, network) => {
            eq_(network, 'polygon');
            addresses.push(target);
            return { abi };
        };
        try {
            const result = await $traces.loadTransaction(client, { hash, tracer: 'callTracer' });
            eq_(result.call.method, 'echo');
            deepEq_(result.call.args, { value: '42' });
            eq_(result.call.return, '43');
            eq_(result.call.calls[0].type, 'DELEGATECALL');
            deepEq_(result.call.calls[0].args, { value: '42' });
            eq_(result.call.calls[0].return, '43');
            deepEq_(addresses, [address, nested]);
            deepEq_(JSON.parse(JSON.stringify(result)), result);
            eq_(result.formatted.includes('\u001b'), false);
            eq_(result.formatted.includes(nested), true);
            eq_(result.formatted.includes('value=1'), true);
            deepEq_(requests, [{ method: 'debug_traceTransaction', params: [hash, { tracer: 'callTracer', tracerConfig: { withLog: true } }] }]);
        } finally {
            $abiProvider.getAbi = original;
        }
    },
    async 'callTracer preserves raw data and independent nested failures'() {
        const { client, state } = fixture();
        state.trace = {
            type: 'CALL', to: address, input, output,
            calls: [{ type: 'CALL', to: nested, input, output: '0x08c379a0', error: 'execution reverted' }],
        } as any;
        const getABI = async () => { throw new Error('Unknown ABI'); };
        let result = await $traces.loadTransaction(client, { hash, tracer: 'callTracer', getABI });
        eq_(result.call.failed, false);
        eq_(result.call.input, input);
        eq_(result.call.return, output);
        eq_(result.call.calls[0].failed, true);
        eq_(result.call.calls[0].error, 'execution reverted');
        eq_(result.call.calls[0].return, '0x08c379a0');
        eq_(result.formatted.includes('[FAILED]'), true);
        state.trace = { type: 'CALL', to: address, input, error: 'out of gas' } as any;
        result = await $traces.loadTransaction(client, { hash, tracer: 'callTracer', getABI });
        eq_(result.call.failed, true);
        eq_(result.call.error, 'out of gas');
        eq_(result.call.return, null);
    },
    async 'callTracer supports creation and does not decode initcode as a function'() {
        const { client, state } = fixture();
        state.tx.to = null;
        state.trace = { type: 'CREATE', to: address, input, output, calls: [
            { type: 'CREATE2', to: nested, input, output },
            { type: 'STATICCALL', to: nested, input, output },
        ] } as any;
        let lookups = 0;
        const result = await $traces.loadTransaction(client, {
            hash, tracer: 'callTracer',
            async getABI() {
                lookups++;
                return { abi };
            },
        });
        eq_(result.call.type, 'CREATE');
        eq_(result.call.to, address);
        eq_(result.call.method, null);
        eq_(result.call.input, input);
        eq_(result.call.return, output);
        eq_(result.call.calls[0].method, null);
        eq_(result.call.calls[1].method, 'echo');
        eq_(lookups, 1);
        deepEq_(JSON.parse(JSON.stringify(result)), result);
    },
    async 'callTracer rejects opcode responses and preserves transport errors without fallback'() {
        const { client, state, requests } = fixture();
        let caught = await $promise.caught($traces.loadTransaction(client, { hash, tracer: 'callTracer' }));
        eq_(caught.error.message.includes('native callTracer frames'), true);
        state.error = Object.assign(new Error('invalid parameters'), { code: -32602 });
        caught = await $promise.caught($traces.loadTransaction(client, { hash, tracer: 'callTracer' }));
        eq_(caught.error, state.error);
        eq_(requests.length, 2);
        eq_(requests.every(x => x.params[1].tracer === 'callTracer'), true);
    },
    async 'decodes mined and nested calls using the source network'() {
        const { client, requests } = fixture();
        const original = $abiProvider.getAbi;
        const addresses = [];
        $abiProvider.getAbi = async (target, network) => {
            eq_(network, 'polygon');
            addresses.push(target);
            return { abi };
        };
        try {
            const result = await $traces.loadTransaction(client, { hash, tracer: 'opcode' });
            eq_(result.call.method, 'echo');
            deepEq_(result.call.args, { value: '42' });
            eq_(result.call.return, '43');
            eq_(result.call.calls[0].to, nested);
            deepEq_(result.call.calls[0].args, { value: '42' });
            eq_(result.call.calls[0].return, '43');
            deepEq_(addresses, [address, nested]);
            deepEq_(JSON.parse(JSON.stringify(result)), result);
            eq_(result.formatted.includes('\u001b'), false);
            eq_(result.formatted.includes(address), true);
            deepEq_(requests, [{ method: 'debug_traceTransaction', params: [hash, { disableStack: false, disableMemory: false, enableMemory: true }] }]);
        } finally {
            $abiProvider.getAbi = original;
        }
    },
    async 'honors custom ABI lookup and keeps load behavior'() {
        const { client, state } = fixture();
        const getABI = async () => ({ abi });
        const mined = await $traces.loadTransaction(client, { hash, getABI, tracer: 'opcode' });
        const existing = await $traces.load(client, { tx: state.tx as any, traces: { ...state.trace, returnValue: output } as any, getABI });
        deepEq_(mined, existing);
    },
    async 'retains unknown ABI raw bytes, reverts, and creation'() {
        const { client, state } = fixture();
        const getABI = async () => { throw new Error('Unknown ABI'); };
        let result = await $traces.loadTransaction(client, { hash, getABI, tracer: 'opcode' });
        eq_(result.call.input, input);
        eq_(result.call.return, output);
        eq_(result.call.abi, null);
        state.trace.failed = true;
        state.trace.returnValue = '08c379a0';
        result = await $traces.loadTransaction(client, { hash, getABI, tracer: 'opcode' });
        eq_(result.call.failed, true);
        eq_(result.call.return, '0x08c379a0');
        eq_(result.formatted.includes('[FAILED]'), true);
        state.tx.to = null;
        state.trace.failed = false;
        result = await $traces.loadTransaction(client, { hash, getABI, tracer: 'opcode' });
        eq_(result.call.type, 'CREATE');
        eq_(result.call.to, null);
        eq_(result.call.input, input);
        deepEq_(JSON.parse(JSON.stringify(result)), result);
    },
    async 'rejects missing and pending transactions before tracing'() {
        for (const tx of [null, { blockNumber: null, blockHash: null }]) {
            const { client, state, requests } = fixture();
            state.tx = tx as any;
            const { error } = await $promise.caught($traces.loadTransaction(client, { hash }));
            eq_(error.message.includes(tx == null ? 'not found' : 'pending'), true);
            eq_(requests.length, 0);
        }
    },
    async 'preserves RPC failures and explains unavailable tracing or state'() {
        for (const [message, code, expected] of [
            ['Method not found', -32601, 'unsupported'],
            ['missing trie node 0x1234', -32000, 'Historical state'],
            ['execution timeout', -32000, null],
            ['invalid parameters', -32602, null],
            ['invalid tracerConfig: withLog', -32602, null],
            ['connection reset', 'ECONNRESET', null],
        ]) {
            const { client, state, requests } = fixture();
            state.error = Object.assign(new Error(message as string), { code, data: 'details' });
            const { error } = await $promise.caught($traces.loadTransaction(client, { hash }));
            if (expected) {
                eq_(error.message.includes(expected), true);
                eq_(error.cause, state.error);
            } else {
                eq_(error, state.error);
            }
            eq_(requests.length, 1);
        }
    },
    async 'rejects callTracer output and incomplete opcode logs'() {
        for (const trace of [{ type: 'CALL' }, { structLogs: [{ op: 'STOP', depth: 1 }] }]) {
            const { client, state } = fixture();
            state.trace = trace as any;
            const { error } = await $promise.caught($traces.loadTransaction(client, { hash, tracer: 'opcode' }));
            eq_(error.message.includes('debug_traceTransaction'), true);
        }
    },
    async 'preserves existing trace API formats'() {
        const { client, requests, state } = fixture();
        eq_(await client.getTransactionTrace(hash), state.trace);
        deepEq_(requests[0].params[1], { disableStack: false, disableMemory: false, enableMemory: true });
        state.trace = { type: 'CALL', calls: [] } as any;
        eq_(await client.debug.getTransactionTrace(hash), state.trace);
        deepEq_(requests[1].params, [hash, { tracer: 'callTracer' }]);
    },
});
