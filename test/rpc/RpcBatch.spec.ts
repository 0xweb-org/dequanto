import { UTest } from 'atma-utest';
import assert from 'assert';
import Sinon from 'sinon';
import { EthWeb3Client } from 'dequanto/clients/EthWeb3Client';
import { Rpc } from 'dequanto/rpc/Rpc';
import { RpcError } from 'dequanto/rpc/RpcError';
import { TTransport } from 'dequanto/rpc/transports/ITransport';
import { MessageBasedTransport } from 'dequanto/rpc/transports/MessageBasedTransport';
import { WebSocketProvider } from 'dequanto/rpc/transports/WsTransportIsomorphic';

class MockTransport extends MessageBasedTransport {
    sent = [];
    fail = false;

    get pending() {
        return this.requests.size;
    }
    protected async send(message: string) {
        this.sent.push(JSON.parse(message));
        if (this.fail) {
            throw new Error('Send failed');
        }
    }
    receive(data: unknown) {
        this.onMessage(JSON.stringify(data));
    }
    disconnect() {
        this.onDisconnected();
    }
}

function request(id: number): TTransport.Request {
    return { id, jsonrpc: '2.0', method: 'eth_blockNumber', params: [] };
}
function response(id: number) {
    return { id, result: id * 10 };
}

const httpUrl = 'http://mock-batch';
async function withHttp(reply: (body: TTransport.Request[]) => unknown, run: (rpc: Rpc) => Promise<void>) {
    const original = globalThis.fetch;
    globalThis.fetch = async (_, options) => Response.json(reply(JSON.parse(String(options.body))));
    try {
        await run(new Rpc(httpUrl));
    } finally {
        globalThis.fetch = original;
    }
}

UTest.create({
    async 'accepts arrays, individual messages and partial arrays in any order'() {
        const batch = [1, 2, 3, 4].map(request);
        for (const messages of [
            [[1, 2, 3, 4]], [[2, 4, 3, 1]], [1, 2, 3, 4], [2, 4, 3, 1],
            [[4, 2], [1, 3]], [4, [1, 3], 2],
        ]) {
            const transport = new MockTransport();
            const pending = transport.request(batch);
            deepEq_(transport.sent, [batch]);
            eq_(transport.pending, 4);
            for (const part of messages) {
                transport.receive(Array.isArray(part) ? part.map(response) : response(part));
            }
            deepEq_(await pending, [1, 2, 3, 4].map(response));
            eq_(transport.pending, 0);
        }
    },
    async 'isolates concurrent requests and ignores unknown, duplicate and late responses'() {
        const transport = new MockTransport();
        const a = transport.request([request(1), request(2)]);
        const b = transport.request([request(3), request(4)]);
        const single = transport.request(request(5));
        transport.receive([response(3), response(2), response(99), { id: 2, result: -1 }]);
        transport.receive([response(5), response(1)]);
        deepEq_(await single, response(5));
        deepEq_(await a, [response(1), response(2)]);
        transport.receive(response(1));
        const error = { id: 4, error: { code: -32_000, message: 'failed' } };
        transport.receive(error);
        deepEq_(await b, [response(3), error]);
        eq_(transport.pending, 0);
    },
    async 'one deadline clears a partial batch and ignores expired replies'() {
        await Promise.resolve();
        const clock = Sinon.useFakeTimers();
        try {
            const transport = new MockTransport({ url: 'ws://mock', timeout: 50 });
            const pending = transport.request([request(1), request(2)]);
            eq_(Object.keys(clock.timers).length, 1);
            clock.tick(49);
            transport.receive(response(1));
            eq_(transport.pending, 2);
            clock.tick(1);
            const result = await pending as unknown as TTransport.Response;
            eq_(result.error.code, 1006);
            assert.match(result.error.message, /timed out after 50ms/);
            eq_(transport.pending, 0);
            transport.receive(response(2));
            eq_(Object.keys(clock.timers).length, 0);
        } finally {
            clock.restore();
        }
    },
    async 'disconnect and send failure settle the entire batch'() {
        for (const fail of [false, true]) {
            const transport = new MockTransport();
            transport.fail = fail;
            const pending = transport.request([request(1), request(2)]);
            if (!fail) {
                transport.receive(response(1));
                transport.disconnect();
            }
            const result = await pending as unknown as TTransport.Response;
            eq_(result.error.code, 1006);
            eq_(result.error.reason, 'connection failed');
            eq_(transport.pending, 0);
        }
    },
    async 'subscription notifications remain independent of batch routing'() {
        const transport = new MockTransport();
        const setup = transport.subscribe({ ...request(1), method: 'eth_subscribe', params: ['logs'] });
        transport.receive({ id: 1, result: 'opaque' });
        const sub = await setup;
        const logs = [];
        sub.subscribe(log => logs.push(log));
        const pending = transport.request([request(2), request(3)]);
        transport.receive(response(3));
        transport.receive({ method: 'eth_subscription', params: { subscription: 'opaque', result: { removed: true } } });
        transport.receive(response(2));
        deepEq_(await pending, [response(2), response(3)]);
        deepEq_(logs, [{ removed: true }]);
        const release = sub.unsubscribe();
        await Promise.resolve();
        transport.receive({ id: transport.sent[2].id, result: true });
        await release;
        eq_(transport.pending, 0);
    },
    async 'HTTP uses one deadline through response body parsing'() {
        await Promise.resolve();
        const clock = Sinon.useFakeTimers();
        const original = globalThis.fetch;
        let reading = false;
        let signal: AbortSignal;
        globalThis.fetch = async (_, options) => {
            signal = options.signal;
            const response = Response.json([]);
            response.json = () => new Promise((resolve, reject) => {
                reading = true;
                signal.addEventListener('abort', () => reject(signal.reason));
            });
            return response;
        };
        try {
            const rpc = new Rpc({ url: httpUrl, timeout: 50 });
            const pending = rpc.batch([{ method: 'eth_blockNumber' }], { allowErrors: true });
            eq_(Object.keys(clock.timers).length, 1);
            await Promise.resolve();
            eq_(reading, true);
            clock.tick(50);
            await assert.rejects(pending, e => e instanceof RpcError && e.code === 1006);
            eq_(signal.aborted, true);
        } finally {
            globalThis.fetch = original;
            clock.restore();
        }
    },
    async 'HTTP restores method-specific decoding and associates errors with their requests'() {
        const actions = [{ method: 'eth_blockNumber' }, { method: 'eth_getBalance' }, { method: 'eth_call' }];
        await withHttp(([a, b, c]) => [
            { id: c.id, error: { code: 43, message: 'rejected' } },
            { id: a.id, result: '0x10' }, { id: b.id, result: '0x20' }
        ], async rpc => {
            const results = await rpc.batch(actions, { allowErrors: true });
            assert.strictEqual(results[0], 16);
            assert.strictEqual(results[1], 32n);
            assert.strictEqual(results[2].request, actions[2]);
            eq_(results[2].error.message, 'rejected');
            await assert.rejects(rpc.batch(actions), e => e instanceof RpcError && e.code === 43 && /3\/3 .*eth_call/.test(e.message));
        });
    },
    async 'HTTP rejects missing and duplicate IDs and supports a single response object'() {
        const actions = [{ method: 'eth_blockNumber' }, { method: 'eth_blockNumber' }];
        await withHttp(([a]) => [response(a.id)], async rpc => {
            await assert.rejects(rpc.batch(actions), /missing response for ID/);
        });
        await withHttp(([a]) => [response(a.id), response(a.id)], async rpc => {
            await assert.rejects(rpc.batch(actions), /duplicate response ID/);
        });
        await withHttp(([a]) => ({ id: a.id, result: '0x10' }), async rpc => {
            deepEq_(await rpc.batch([actions[0]]), [16]);
        });
    },
    async 'getBlocks preserves descending order over HTTP and split WebSocket messages'() {
        const numbers = [26_720_814, 26_720_813, 26_720_812, 26_720_811];
        const batches = [];
        function reply(body: TTransport.Request[]) {
            batches.push(body);
            return [1, 3, 2, 0].map(i => ({ id: body[i].id, result: { number: body[i].params[0] } }));
        }
        async function check(url: string) {
            const client = new EthWeb3Client({ endpoints: [{ url, timeout: 1_000 }] });
            const blocks = await client.getBlocks(numbers);
            deepEq_(blocks.map(x => x.number), numbers);
        }
        await withHttp(reply, () => check(httpUrl));
        const original = WebSocketProvider.get;
        WebSocketProvider.get = async () => class extends EventTarget {
            constructor() {
                super();
                queueMicrotask(() => this.dispatchEvent(new Event('open')));
            }
            send(message: string) {
                for (const item of reply(JSON.parse(message))) {
                    this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(item) }));
                }
            }
        } as any;
        try {
            await check('ws://mock-batch');
        } finally {
            WebSocketProvider.get = original;
        }
        deepEq_(batches.map(x => x.length), [4, 4]);
    },
});
