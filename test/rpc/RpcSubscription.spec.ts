import { UTest } from 'atma-utest';
import { WebSocket, WebSocketServer } from 'ws';
import Sinon from 'sinon';
import { WsTransport } from 'dequanto/rpc/transports/WsTransport';
import { Rpc } from 'dequanto/rpc/Rpc';
import { RpcError } from 'dequanto/rpc/RpcError';
import { ClientEventsStream } from 'dequanto/clients/ClientEventsStream';
import { EthWeb3Client } from 'dequanto/clients/EthWeb3Client';
import { RpcSubscription, RpcLogFilterOptions } from 'dequanto/rpc/RpcSubscription';
import { WebSocketProvider } from 'dequanto/rpc/transports/WsTransportIsomorphic';
import { $promise } from 'dequanto/utils/$promise';
const getWebSocket = WebSocketProvider.get;

const filter: RpcLogFilterOptions = {
    address: ['0x1234', '0x5678'],
    topics: ['0xaaaa', null, ['0xbbbb', '0xcccc']]
};
const rawLog = {
    address: '0x1234', topics: ['0xaaaa', '0xdddd', '0xbbbb'], data: '0x0102',
    blockNumber: '0x10', blockHash: '0xblock', transactionHash: '0xtx',
    transactionIndex: '0x0', logIndex: '0x2', removed: true, extra: 'preserved'
};

UTest.create({
    $before() {
        WebSocketProvider.get = async () => WebSocket as any;
    },
    $after() {
        WebSocketProvider.get = getWebSocket;
    },

    async 'connection failures retry with capped backoff and cancellation clears retries'() {
        // Let the runner install its real-time watchdog before replacing timers.
        await Promise.resolve();
        let clock = Sinon.useFakeTimers();
        WebSocketProvider.get = async () => MockSocket as any;
        MockSocket.instances = [];
        MockSocket.fail = false;
        try {
            let transport = new WsTransport({ url: 'ws://mock-backoff', timeout: 0 });
            let sub = await transport.subscribe({ id: 1, jsonrpc: '2.0', method: 'eth_subscribe', params: ['logs', filter] });
            sub.subscribe(() => {}, () => {});
            MockSocket.fail = true;
            MockSocket.instances[0].close();
            let delays = [250, 500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000];
            for (let delay of delays) {
                let before = MockSocket.instances.length;
                clock.tick(delay - 1);
                eq_(MockSocket.instances.length, before);
                clock.tick(1);
                for (let i = 0; i < 20; i++) {
                    await Promise.resolve();
                }
                eq_(MockSocket.instances.length, before + 1);
            }
            await sub.unsubscribe();
            let count = MockSocket.instances.length;
            clock.tick(60_000);
            for (let i = 0; i < 20; i++) {
                await Promise.resolve();
            }
            eq_(MockSocket.instances.length, count);
            eq_((transport as any).ws.requests.size, 0);
            eq_((transport as any).ws.activeSubscriptions.size, 0);
            eq_((transport as any).ws.subscriptions.size, 0);
            eq_(MockSocket.instances.every(socket => socket.listenerCount === 0), true);
        } finally {
            clock.restore();
            WebSocketProvider.get = async () => WebSocket as any;
        }
    },

    async 'initial connection failure is rejected and custom late acknowledgements are released after timeout'() {
        WebSocketProvider.get = async () => MockSocket as any;
        MockSocket.fail = true;
        try {
            let client = new EthWeb3Client({ endpoints: [
                { url: 'https://other.example/private' },
                { url: 'wss://user:password@mock-unavailable:8443/v3/private?apiKey=secret#fragment', timeout: 100 }
            ] });
            let { error } = await $promise.caught(client.subscribe('logs', filter));
            eq_(error.code, 1006);
            eq_(error.rpcHost, 'mock-unavailable');
            eq_(error.message, 'WebSocket connection failed [mock-unavailable]');
        } finally {
            WebSocketProvider.get = async () => WebSocket as any;
        }
        let releaseCount = 0;
        let acknowledge;
        let transport = {
            timeout: 10,
            request: async () => ({ id: 1, result: true }),
            subscribe: () => new Promise(resolve => acknowledge = resolve),
            unsubscribe: async () => { releaseCount++; }
        };
        let rpc = new Rpc(transport as any);
        let { error } = await $promise.caught(rpc.eth_subscribe('logs', filter));
        eq_(error.code, 1006);
        acknowledge(new RpcSubscription('late-id', transport as any));
        await until(() => releaseCount === 1);
        eq_(releaseCount, 1);
    },

    async 'raw filters, removed logs, opaque IDs, late status and independent callbacks'() {
        await withServer(async rpc => {
            rpc.ids = ['0xffffffffffffffffffffffffffffffff', 'opaque:subscription/id'];
            let first = await rpc.listen('logs', filter);
            let second = await rpc.listen('logs', filter);
            eq_(first.id, rpc.ids[0]);
            eq_(second.id, rpc.ids[1]);
            deepEq_(rpc.subscribes.map(x => x.params), [['logs', filter], ['logs', filter]]);
            let statuses = [];
            let off = first.onStatus(status => statuses.push(status));
            deepEq_(statuses, ['connected']);
            let values = [];
            let token = first.subscribe(log => values.push(log));
            rpc.notify(first.id, rawLog);
            await until(() => values.length === 1);
            deepEq_(values[0], rawLog);
            let more = [];
            first.subscribe(log => more.push(log));
            eq_(values.length, 1);
            eq_(more.length, 0);
            token.unsubscribe();
            let secondValues = [];
            second.subscribe(log => secondValues.push(log));
            rpc.notify(first.id, rawLog);
            rpc.notify(second.id, rawLog);
            await until(() => more.length === 1 && secondValues.length === 1);
            eq_(values.length, 1);
            let a = first.unsubscribe();
            let b = first.unsubscribe();
            eq_(a, b);
            await Promise.all([a, b]);
            deepEq_(rpc.unsubscribes.map(x => x.params), [[rpc.ids[0]]]);
            deepEq_(statuses, ['connected', 'closed']);
            let late;
            first.onStatus(status => late = status);
            eq_(late, 'closed');
            rpc.notify(first.id, rawLog);
            rpc.notify(second.id, rawLog);
            await until(() => secondValues.length === 2);
            eq_(more.length, 1);
            off();
            await second.unsubscribe();
            deepEq_(rpc.unsubscribes.map(x => x.params), rpc.ids.map(id => [id]));
        });
    },

    async 'provider-shared IDs retain owners and can be acquired after the first owner closes'() {
        await withServer(async rpc => {
            rpc.ids = ['shared', 'shared', 'shared'];
            let first = await rpc.listen('logs', filter);
            let second = await rpc.listen('logs', filter);
            let firstCalls = 0;
            let secondCalls = 0;
            first.subscribe(() => firstCalls++);
            second.subscribe(() => secondCalls++);
            rpc.notify('shared', rawLog);
            await until(() => firstCalls === 1 && secondCalls === 1);
            await first.unsubscribe();
            eq_(rpc.unsubscribes.length, 0);
            let third = await rpc.listen('logs', filter);
            let thirdCalls = 0;
            third.subscribe(() => thirdCalls++);
            let current;
            third.onStatus(status => current = status);
            eq_(current, 'connected');
            rpc.notify('shared', rawLog);
            await until(() => secondCalls === 2 && thirdCalls === 1);
            eq_(firstCalls, 1);
            await second.unsubscribe();
            eq_(rpc.unsubscribes.length, 0);
            await third.unsubscribe();
            deepEq_(rpc.unsubscribes.map(x => x.params), [['shared']]);
        });
    },

    async 'reused IDs across connections cannot release a different handle'() {
        await withServer(async rpc => {
            rpc.ids = ['first', 'second', 'second', 'third'];
            let first = await rpc.listen('logs', filter);
            let second = await rpc.listen('logs', filter);
            let firstCalls = 0;
            first.subscribe(() => firstCalls++, () => {});
            second.subscribe(() => {}, () => {});
            rpc.hold = true;
            rpc.disconnect();
            await until(() => rpc.subscribes.length === 3);
            rpc.acknowledge();
            await until(() => rpc.subscribes.length === 4);
            eq_(first.id, second.id);
            await second.unsubscribe();
            eq_(rpc.unsubscribes.length, 0);
            rpc.acknowledge();
            await until(() => rpc.unsubscribes.length === 1);
            deepEq_(rpc.unsubscribes[0].params, ['third']);
            rpc.notify(first.id, rawLog);
            await until(() => firstCalls === 1);
            await first.unsubscribe();
            deepEq_(rpc.unsubscribes[1].params, ['second']);
        });
    },

    async 'reconnect preserves a filter snapshot and never duplicates delivery'() {
        await withServer(async rpc => {
            let original = JSON.parse(JSON.stringify(filter));
            let sub = await rpc.listen('logs', original);
            original.address = '0xchanged';
            original.topics[0] = '0xchanged';
            let statuses = [];
            let errors = [];
            let logs = [];
            sub.onStatus(status => statuses.push(status));
            sub.subscribe(log => logs.push(log), error => errors.push(error));
            let eventStream = new ClientEventsStream('0x1234', [], sub);
            let forwardedErrors = [];
            eventStream.subscribe(() => {}, error => forwardedErrors.push(error));
            let oldId = sub.id;
            rpc.disconnect();
            await until(() => statuses.includes('reconnecting'));
            let current;
            let off = sub.onStatus(status => current = status);
            eq_(current, 'reconnecting');
            await until(() => rpc.subscribes.length === 2 && current === 'connected');
            deepEq_(rpc.subscribes[1].params, ['logs', filter]);
            notEq_(sub.id, oldId);
            await sub.unsubscribe((eventStream as any).onDataInner);
            rpc.notify(oldId, rawLog);
            rpc.notify(sub.id, rawLog);
            await until(() => logs.length === 1);
            await $promise.wait(30);
            eq_(logs.length, 1);
            eq_(errors.length, 1);
            eq_(forwardedErrors.length, 1);
            deepEq_(statuses, ['connected', 'reconnecting', 'connected']);
            off();
            await sub.unsubscribe();
            deepEq_(rpc.unsubscribes[0].params, [sub.id]);
        });
    },

    async 'rejects missing WS and rejected requests without exposing provider secrets'() {
        let client = new EthWeb3Client({ endpoints: [{ url: 'http://127.0.0.1:1' }] });
        let result = await $promise.caught(client.subscribe('logs', filter));
        has_(result.error.message, 'No WebSocket endpoint');
        await withServer(async rpc => {
            rpc.rejectSubscriptions = true;
            let { error } = await $promise.caught(rpc.listen('logs', filter));
            eq_(error.code, -32601);
            eq_(error.message.includes('secret'), false);
            await $promise.wait(300);
            eq_(rpc.subscribes.length, 1);
            rpc.rejectSubscriptions = false;
            let sub = await rpc.listen('logs', filter);
            eq_(sub != null, true);
        });
    },

    async 'preserves provider diagnostics without request context or nested provider data'() {
        await withServer(async rpc => {
            rpc.rejectSubscriptions = true;
            let message = "Origin is not in the key's allowed domains (CORS)";
            rpc.rejection = { code: 43, message, data: { message: 'private detail', data: '0xdead' } };
            let { error } = await $promise.caught(rpc.client.subscribe('logs', filter));
            eq_(error instanceof RpcError, true);
            eq_(error.code, 43);
            eq_(error.message, message + ' [127.0.0.1]');
            eq_(error.rpcHost, '127.0.0.1');
            eq_(error.data, undefined);
            rpc.rejection = { code: -32602 };
            let missing = await $promise.caught(rpc.client.subscribe('logs', filter));
            eq_(missing.error.code, -32602);
            eq_(missing.error.message, 'RPC rejected eth_subscribe [127.0.0.1]');
        });
    },

    'omits invalid or unknown endpoints without exposing their contents'() {
        for (let endpoint of [undefined, 'private-key', 'wss://user:secret@/private', 'file://private/path']) {
            let error = RpcError.fromSubscription({ code: 43, message: 'Denied' }, undefined, endpoint);
            eq_(error.rpcHost, undefined);
            eq_(error.message, 'Denied');
        }
    },

    'strips endpoint credentials, headers, keys and serialized request parameters'() {
        for (let suffix of [
            'Authorization: Bearer private-token',
            'authorization: Basic dXNlcjpwYXNz',
            'X-API-Key: private-key',
            'API key "private-key"',
            'apiKey="private key"',
            'username=alice password=hidden',
            'alice:hidden@rpc.example',
            'params=' + JSON.stringify(filter),
            '(eth_subscribe ' + JSON.stringify(['logs', filter]) + ')',
            'headers: {"Authorization":"private"}',
            '\n    at WebSocket.send (private.ts:1)'
        ]) {
            let error = RpcError.fromSubscription({ code: 0, message: 'Access denied ' + suffix });
            eq_(error.message, 'Access denied');
            eq_(error.code, 0);
        }
        for (let message of [null, '   ', { secret: true }, 'Authorization: Bearer secret', 'https://rpc.example/private']) {
            eq_(RpcError.fromSubscription({ code: 43, message }).message, 'RPC subscription failed');
        }
        let safe = 'Subscriptions require an upgrade from the basic plan';
        eq_(RpcError.fromSubscription({ code: 43, message: safe }).message, safe);
    },

    async 'permanent rejection on restoration becomes unavailable and stops retrying'() {
        await withServer(async rpc => {
            let sub = await rpc.listen('logs', filter);
            let statuses = [];
            let errors = [];
            sub.onStatus(status => statuses.push(status));
            sub.subscribe(() => {}, error => errors.push(error));
            rpc.rejectSubscriptions = true;
            rpc.rejection = {
                code: 43,
                message: 'Origin denied at wss://user:secret@host/key?token=private Authorization: Bearer secret',
                data: { message: 'private detail' }
            };
            let initial = await $promise.caught(rpc.client.subscribe('logs', filter));
            rpc.disconnect();
            await until(() => statuses.includes('unavailable'));
            await $promise.wait(600);
            eq_(rpc.subscribes.length, 3);
            eq_(errors.length, 2);
            eq_(errors[1] instanceof RpcError, true);
            eq_(errors[1].code, 43);
            eq_(errors[0].rpcHost, '127.0.0.1');
            eq_(errors[1].rpcHost, '127.0.0.1');
            eq_(errors[1].message, 'Origin denied at [redacted] [127.0.0.1]');
            eq_(errors[1].message, initial.error.message);
            eq_(errors[1].data, undefined);
            deepEq_(statuses, ['connected', 'reconnecting', 'unavailable']);
        });
    },

    async 'setup cancellation rejects promptly and releases a late acknowledgement'() {
        await withServer(async rpc => {
            rpc.hold = true;
            let controller = new AbortController();
            let settled = false;
            let pending = $promise.caught(rpc.listen('logs', filter, { signal: controller.signal }));
            pending.then(() => settled = true);
            await until(() => rpc.subscribes.length === 1);
            eq_(settled, false);
            controller.abort();
            let { error } = await pending;
            eq_(error.name, 'AbortError');
            rpc.acknowledge();
            await until(() => rpc.unsubscribes.length === 1);
            deepEq_(rpc.unsubscribes[0].params, ['subscription-1']);
            rpc.disconnect();
            await $promise.wait(350);
            eq_(rpc.subscribes.length, 1);
            let before = new AbortController();
            before.abort();
            let aborted = await $promise.caught(rpc.listen('logs', filter, { signal: before.signal }));
            eq_(aborted.error.name, 'AbortError');
            eq_(rpc.subscribes.length, 1);
        });
    },

    async 'cancel during restoration releases late IDs and prevents delivery or retries'() {
        await withServer(async rpc => {
            let controller = new AbortController();
            let sub = await rpc.listen('logs', filter, { signal: controller.signal });
            let calls = 0;
            sub.subscribe(() => calls++, () => {});
            rpc.hold = true;
            rpc.disconnect();
            await until(() => rpc.subscribes.length === 2);
            controller.abort();
            await sub.unsubscribe();
            rpc.acknowledge();
            await until(() => rpc.unsubscribes.length === 1);
            deepEq_(rpc.unsubscribes[0].params, ['subscription-2']);
            rpc.notify('subscription-2', rawLog);
            rpc.disconnect();
            await $promise.wait(350);
            eq_(calls, 0);
            eq_(rpc.subscribes.length, 2);
        });
    },

    async 'cancel before backoff completes leaves other socket consumers working'() {
        await withServer(async rpc => {
            let first = await rpc.listen('logs', filter);
            let second = await rpc.listen('logs', filter);
            let statuses = [];
            first.subscribe(() => {}, () => {});
            second.subscribe(() => {}, () => {});
            first.onStatus(status => statuses.push(status));
            rpc.disconnect();
            await until(() => statuses.includes('reconnecting'));
            await first.unsubscribe();
            await until(() => rpc.subscribes.length === 3);
            await $promise.wait(50);
            eq_(rpc.subscribes.length, 3);
            let calls = 0;
            second.subscribe(() => calls++);
            rpc.notify(second.id, rawLog);
            await until(() => calls === 1);
            await second.unsubscribe();
            rpc.disconnect();
            await $promise.wait(350);
            eq_(rpc.subscribes.length, 3);
        });
    },

    async 'mapped consumers retain shared subscription and legacy aliases and callbacks work'() {
        await withServer(async rpc => {
            let callbacks = [];
            let root = await rpc.listen('newBlockHeaders', (error, value) => callbacks.push([error, value]));
            let mapped = root.map(value => value);
            rpc.handles.push(mapped);
            let mappedValues = [];
            mapped.subscribe(value => mappedValues.push(value), () => {});
            deepEq_(rpc.subscribes[0].params, ['newHeads']);
            rpc.notify(root.id, { number: '0x10' });
            await until(() => callbacks.length === 1);
            eq_(callbacks[0][0], null);
            eq_(callbacks[0][1].number, 16);
            await root.unsubscribe();
            eq_(rpc.unsubscribes.length, 0);
            rpc.notify(mapped.id, { number: '0x11' });
            await until(() => mappedValues.length === 2);
            eq_(callbacks.length, 1);
            rpc.disconnect();
            await until(() => rpc.subscribes.length === 2);
            await $promise.wait(30);
            rpc.notify(mapped.id, { number: '0x12' });
            await until(() => mappedValues.length === 3);
            await mapped.unsubscribe();
            eq_(rpc.unsubscribes.length, 1);
            let pending = [];
            let tx = await rpc.listen('pendingTransactions', (error, hash) => pending.push(hash));
            deepEq_(rpc.subscribes[2].params, ['newPendingTransactions']);
            rpc.notify(tx.id, '0xtx');
            await until(() => pending.length === 1);
            eq_(pending[0], '0xtx');
        });
    }
});

async function until(check: () => boolean) {
    await $promise.waitForTrue(check, { intervalMs: 5, timeoutMs: 3_000 });
}

async function withServer(run: (rpc: SocketRpc) => Promise<void>) {
    let rpc = new SocketRpc();
    await rpc.start();
    try {
        await run(rpc);
    } finally {
        await rpc.close();
    }
}

class SocketRpc {
    server: WebSocketServer;
    client: EthWeb3Client;
    handles: RpcSubscription<any>[] = [];
    requests: any[] = [];
    ids: string[] = [];
    rejectSubscriptions = false;
    rejection: { code: number, message?: string, data?: unknown } = {
        code: -32601, message: 'Rejected wss://user:secret@host/secret?token=secret'
    };
    hold = false;
    private waiting: (() => void)[] = [];

    get subscribes() {
        return this.requests.filter(x => x.method === 'eth_subscribe');
    }
    get unsubscribes() {
        return this.requests.filter(x => x.method === 'eth_unsubscribe');
    }
    async start() {
        this.server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        await new Promise<void>(resolve => this.server.on('listening', resolve));
        let port = (this.server.address() as any).port;
        this.client = new EthWeb3Client({ endpoints: [{ url: 'ws://127.0.0.1:' + port, timeout: 1_000 }] });
        this.server.on('connection', socket => {
            socket.on('message', data => {
                let request = JSON.parse(data.toString());
                this.requests.push(request);
                let result = request.method === 'eth_subscribe'
                    ? this.ids[this.subscribes.length - 1] ?? 'subscription-' + this.subscribes.length
                    : true;
                let reply = () => socket.send(JSON.stringify(this.rejectSubscriptions && request.method === 'eth_subscribe'
                    ? { id: request.id, error: this.rejection }
                    : { id: request.id, result }));
                if (this.hold && request.method === 'eth_subscribe') {
                    this.waiting.push(reply);
                } else {
                    reply();
                }
            });
        });
    }
    async listen(type: string, ...args: any[]) {
        let handle = await (this.client.subscribe as any)(type, ...args) as RpcSubscription<any>;
        this.handles.push(handle);
        return handle;
    }
    acknowledge() {
        for (let reply of this.waiting.splice(0)) {
            reply();
        }
    }
    notify(id, result) {
        for (let socket of this.server.clients) {
            socket.send(JSON.stringify({ method: 'eth_subscription', params: { subscription: id, result } }));
        }
    }
    disconnect() {
        for (let socket of this.server.clients) {
            socket.terminate();
        }
    }
    async close() {
        await Promise.allSettled(this.handles.map(handle => handle.unsubscribe()));
        this.disconnect();
        await new Promise<void>(resolve => this.server.close(() => resolve()));
    }
}


/** Deterministic socket for backoff tests; notifications and RPC integration use the local server above. */
class MockSocket {
    static CONNECTING = 0;
    static OPEN = 1;
    static CLOSED = 3;
    static instances: MockSocket[] = [];
    static fail = false;
    readyState = MockSocket.CONNECTING;
    private listeners = new Map<string, Set<Function>>();

    constructor() {
        MockSocket.instances.push(this);
        queueMicrotask(() => {
            if (MockSocket.fail) {
                this.emit('error');
            } else {
                this.readyState = MockSocket.OPEN;
                this.emit('open');
            }
        });
    }
    get listenerCount() {
        return [...this.listeners.values()].reduce((sum, listeners) => sum + listeners.size, 0);
    }
    addEventListener(type, cb, options?) {
        if (options?.once) {
            const once = event => {
                this.removeEventListener(type, once);
                cb(event);
            };
            this.addEventListener(type, once);
            return;
        }
        if (this.listeners.has(type) === false) {
            this.listeners.set(type, new Set());
        }
        this.listeners.get(type).add(cb);
    }
    removeEventListener(type, cb) {
        this.listeners.get(type)?.delete(cb);
    }
    send(data: string) {
        let request = JSON.parse(data);
        queueMicrotask(() => this.emit('message', {
            data: JSON.stringify({ id: request.id, result: 'mock-subscription' })
        }));
    }
    close() {
        this.readyState = MockSocket.CLOSED;
        this.emit('close');
    }
    private emit(type: string, data = {}) {
        for (let cb of [...(this.listeners.get(type) ?? [])]) {
            cb({ type, ...data });
        }
    }
}
