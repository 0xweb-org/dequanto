import { UTest } from 'atma-utest';
import { WebSocket, WebSocketServer } from 'ws';
import { Rpc } from 'dequanto/rpc/Rpc';
import { WebSocketProvider } from 'dequanto/rpc/transports/WsTransportIsomorphic';
import { $promise } from 'dequanto/utils/$promise';

UTest.create({
    async 'prefers native WebSocket without options and uses ws for Node clientConfig'() {
        eq_(await WebSocketProvider.get(), globalThis.WebSocket ?? WebSocket);
        eq_(await WebSocketProvider.get({}), WebSocket);

        let server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
        await new Promise<void>(resolve => server.once('listening', resolve));
        try {
            let header;
            server.on('connection', (socket, request) => {
                header = request.headers['x-test-client'];
                socket.on('message', data => {
                    let { id } = JSON.parse(data.toString());
                    socket.send(JSON.stringify({ id, result: '0x2' }));
                });
            });
            let rpc = new Rpc({
                url: 'ws://127.0.0.1:' + (server.address() as any).port,
                clientConfig: { headers: { 'x-test-client': 'dequanto' } },
                timeout: 1_000
            });
            eq_(await rpc.eth_blockNumber(), 2);
            eq_(header, 'dequanto');
        } finally {
            for (let socket of server.clients) {
                socket.terminate();
            }
            await new Promise<void>(resolve => server.close(() => resolve()));
        }
    },

    async 'reports unsupported browser options through subscription setup'() {
        let original = Object.getOwnPropertyDescriptor(globalThis, 'window');
        Object.defineProperty(globalThis, 'window', { configurable: true, value: {} });
        try {
            let rpc = new Rpc({
                url: 'ws://127.0.0.1:1',
                clientConfig: { headers: { authorization: 'private' } },
                timeout: 1_000
            });
            let { error } = await $promise.caught(rpc.eth_subscribe('newHeads'));
            eq_(error.message, 'WebSocket clientConfig is only supported in Node.js');
        } finally {
            if (original == null) {
                delete (globalThis as any).window;
            } else {
                Object.defineProperty(globalThis, 'window', original);
            }
        }
    }
});
