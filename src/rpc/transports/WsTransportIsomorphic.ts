import { $dependency } from 'dequanto/utils/$dependency';
import type { ClientOptions } from 'ws';
import { UnsupportedWebSocketConfigError } from './ITransport';

declare var MozWebSocket;
declare var window;


let ws = null as typeof import('ws');

if (typeof WebSocket !== 'undefined') {
    ws = WebSocket as any;
}
if (ws == null && typeof MozWebSocket !== 'undefined') {
    ws = MozWebSocket
}
if (ws == null && typeof global !== 'undefined') {
    ws = global.WebSocket || global.MozWebSocket
}
if (ws == null && typeof window !== 'undefined') {
    ws = window.WebSocket || window.MozWebSocket
}
if (ws == null && typeof self !== 'undefined') {
    ws = self.WebSocket || (self as any).MozWebSocket
}

export namespace WebSocketProvider {
    export async function get (clientConfig?: ClientOptions): Promise<typeof ws> {
        if (clientConfig == null && ws != null) {
            return ws;
        }
        if (clientConfig != null && (typeof window !== 'undefined' || typeof process === 'undefined' || !process.versions?.node)) {
            throw new UnsupportedWebSocketConfigError();
        }
        // Node's native WebSocket does not implement the ws ClientOptions API.
        const module = await $dependency.load('ws');
        return module.WebSocket ?? module.default ?? module;
    }
}
