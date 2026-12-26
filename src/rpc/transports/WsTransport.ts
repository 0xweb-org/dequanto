import memd from 'memd';
import { WebSocketProvider } from './WsTransportIsomorphic';
import { getRpcRequestTimeout, TTransport } from './ITransport';
import { MessageBasedTransport } from './MessageBasedTransport';
import { RpcSubscription } from '../RpcSubscription';

export class WsTransport implements TTransport.Transport {
    private ws: WsTransportSingleton;
    public id: string;

    constructor(private options: TTransport.Options.Ws) {
        this.id = options.url;
        this.ws = WsTransportSingleton.create(options.url, options);
    }

    async request(req: TTransport.Request)
    async request(req: TTransport.Request[])
    async request(req: TTransport.Request | TTransport.Request[]) {
        return this.ws.request(req);
    }

    async subscribe<TResult = any>(req: TTransport.Request): Promise<RpcSubscription<TResult>> {
        return this.ws.subscribe<TResult>(req);
    }

    async unsubscribe(req: TTransport.Request & { method: 'eth_unsubscribe', params: [TTransport.SubscriptionId] }) {
        return this.ws.unsubscribe(req);
    }
}

class WsTransportSingleton extends MessageBasedTransport {
    private connection: Promise<import('ws')>;
    private socket: import('ws');
    private cancelConnection: () => void;
    private reconnectTimer: ReturnType<typeof setTimeout>;
    private restoring = false;
    private retry = 0;

    @memd.deco.memoize()
    public static create(url: string, options) {
        return new WsTransportSingleton({ ...options, url });
    }

    constructor(private options: TTransport.Options.Ws) {
        super(options);
    }

    protected async send(message: string) {
        let ws = await this.connect();
        ws.send(message);
    }

    protected override onSubscriptionTimeout() {
        this.socket?.close();
    }

    protected override onSubscriptionsChanged() {
        if (this.hasSubscriptions === false && this.requests.size === 0 && this.restoring) {
            this.cancelConnection?.();
        }
        if (this.hasSubscriptions === false && this.reconnectTimer != null) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
            this.retry = 0;
        }
    }

    private scheduleReconnect() {
        if (this.hasSubscriptions === false || this.reconnectTimer != null || this.restoring) {
            return;
        }
        let delay = Math.min(250 * 2 ** Math.min(this.retry++, 7), 30_000);
        this.reconnectTimer = setTimeout(async () => {
            this.reconnectTimer = null;
            if (this.hasSubscriptions === false) {
                return;
            }
            this.restoring = true;
            try {
                await this.connect();
                await this.restoreSubscriptions();
                this.retry = 0;
            } catch {
                // A failed attempt retains the reconnecting state and retries with capped backoff.
            } finally {
                this.restoring = false;
                if (this.needsRestoration) {
                    this.scheduleReconnect();
                }
            }
        }, delay);
    }

    private connect(): Promise<import('ws')> {
        if (this.connection == null) {
            this.connection = this.open();
            this.connection.catch(() => {
                this.connection = null;
            });
        }
        return this.connection;
    }

    private async open(): Promise<import('ws')> {
        const { url, clientConfig } = this.options;
        const WebSocket = await WebSocketProvider.get(clientConfig);
        return new Promise((resolve, reject) => {
            const ws = clientConfig == null
                ? new WebSocket(url)
                : new WebSocket(url, clientConfig);

            let opened = false;
            let ended = false;
            let timer: ReturnType<typeof setTimeout>;
            const onMessage = ({ data }) => {
                this.onMessage(data);
            };
            const onOpen = () => {
                opened = true;
                this.cancelConnection = null;
                clearTimeout(timer);
                this.socket = ws;
                resolve(ws);
            };
            const onEnd = (event?: { type: string }) => {
                if (ended) {
                    return;
                }
                ended = true;
                this.cancelConnection = null;
                clearTimeout(timer);
                ws.removeEventListener('open', onOpen);
                ws.removeEventListener('message', onMessage);
                ws.removeEventListener('close', onEnd);
                // Keep the error handler until close: ws can emit another error while closing.
                if (event?.type === 'close') {
                    ws.removeEventListener('error', onEnd);
                } else {
                    ws.addEventListener('close', () => ws.removeEventListener('error', onEnd), { once: true });
                }
                this.socket = null;
                this.connection = null;
                if (opened) {
                    this.onDisconnected();
                }
                reject(new Error('WebSocket connection failed'));
                this.scheduleReconnect();
                if (ws.readyState === WebSocket.CONNECTING || ws.readyState === WebSocket.OPEN) {
                    ws.close();
                }
            };
            this.cancelConnection = onEnd;
            ws.addEventListener('message', onMessage);
            ws.addEventListener('open', onOpen);
            ws.addEventListener('close', onEnd);
            ws.addEventListener('error', onEnd);
            let timeout = getRpcRequestTimeout(this.options);
            if (timeout > 0) {
                timer = setTimeout(onEnd, timeout);
            }
        });
    }
}
