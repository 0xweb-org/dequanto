import { UTest } from 'atma-utest';
import assert from 'assert';
import { RpcProbe } from 'dequanto/rpc/RpcProbe';

const endpoint = 'https://example.invalid/rpc/secret?key=private';
const filter = { address: '0x1234', fromBlock: 16 } as const;
const first = { blockNumber: '0x10', logIndex: '0x0', transactionHash: '0xAA', topics: ['0x01'] };
const second = { ...first, blockNumber: '0x11' };
const original = globalThis.fetch;

UTest.create({
    $after() {
        globalThis.fetch = original;
    },
    async 'probes inclusive ranges once each and verifies identities independent of order'() {
        const calls = [];
        const bodies = [];
        globalThis.fetch = async (url, init) => {
            const request = JSON.parse(String(init.body));
            calls.push(request);
            eq_(url, endpoint);
            eq_(new Headers(init.headers).get('authorization'), 'Bearer token');
            const result = [[first], [second, first], [first, first], [first]][request.id - 1];
            const body = JSON.stringify({ jsonrpc: '2.0', id: request.id, result });
            bodies.push(body);
            return new Response(body, { headers: { 'Content-Encoding': 'gzip' } });
        };
        const probe = new RpcProbe({ url: endpoint, headers: { Authorization: 'Bearer token' } });
        const rows = await probe.getLogs({
            ...filter, topics: ['0x01', null, ['0x02', '0x03']], blockCounts: [1, 2, 3, 4],
            referenceLogs: [16, 17].map(blockNumber => ({
                blockNumber, logIndex: 0, transactionHash: '0xaa', topic0: '0x01'
            }))
        });
        deepEq_(calls.map(x => x.params[0].toBlock), ['0x10', '0x11', '0x12', '0x13']);
        eq_(calls[0].method, 'eth_getLogs');
        deepEq_(calls[0].params[0], {
            address: filter.address, topics: ['0x01', null, ['0x02', '0x03']], fromBlock: '0x10', toBlock: '0x10'
        });
        deepEq_(rows.map(x => x.matchesReference), [true, true, false, false]);
        deepEq_(rows.map(x => x.duplicates), [0, 0, 1, 0]);
        deepEq_(rows.map(x => x.logs), [1, 2, 2, 1]);
        eq_(rows[0].host, 'example.invalid');
        eq_(rows[0].encoding, 'gzip');
        eq_(rows[0].bytes, Buffer.byteLength(bodies[0]));
        eq_(rows.every(x => x.headersMs <= x.bodyMs && x.bodyMs <= x.elapsedMs), true);
    },
    async 'continues after errors and omits credentials and raw bodies'() {
        globalThis.fetch = async (_, init) => {
            const { id } = JSON.parse(String(init.body));
            if (id === 1) {
                return Response.json({ id, error: {
                    code: 43, message: 'Limit exceeded. ' + endpoint + ' Authorization: Bearer token', data: 'secret'
                } }, { status: 429 });
            }
            if (id === 2) {
                return new Response('secret', { status: 502 });
            }
            return Response.json({ id, result: [] });
        };
        const rows = await new RpcProbe(endpoint).getLogs(filter);
        deepEq_(rows.map(x => x.blocks), [300, 500, 1_000]);
        eq_(rows[0].code, 43);
        eq_(rows[0].status, 429);
        assert.match(rows[0].error, /Limit exceeded/);
        assert.doesNotMatch(JSON.stringify(rows), /secret|private|Bearer|token/);
        eq_(rows[1].error, 'HTTP 502');
        eq_(rows[2].logs, 0);
        eq_(rows[2].matchesReference, undefined);
    },
    async 'aborts timed-out probes and validates all ranges before sending'() {
        let calls = 0;
        let signal: AbortSignal;
        globalThis.fetch = async (_, init) => {
            calls++;
            signal = init.signal;
            return new Promise<Response>((resolve, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason));
            });
        };
        const probe = new RpcProbe({ url: endpoint, timeout: 10 });
        await assert.rejects(probe.getLogs({ ...filter, blockCounts: [1, 0] }), /block counts/);
        assert.throws(() => new RpcProbe('ws://example.invalid'), /HTTP/);
        eq_(calls, 0);
        const [row] = await probe.getLogs({ ...filter, blockCounts: [1] });
        assert.match(row.error, /timed out/);
        eq_(signal.aborted, true);
        eq_(calls, 1);
    }
});
