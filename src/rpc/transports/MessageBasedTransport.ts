import { getRpcRequestTimeout, RpcRequestTimeoutError, TTransport, UnsupportedWebSocketConfigError } from './ITransport';
import { class_Dfr, class_EventEmitter } from 'atma-utils';
import { RpcSubscription } from '../RpcSubscription';
import { RpcError } from '../RpcError';
import { $rpc } from '../$rpc';

interface PendingRequest {
    deferred: class_Dfr<TTransport.Response | TTransport.Response[]>;
    ids: string[];
    responses: TTransport.Response[];
    remaining: number;
    timeout?: ReturnType<typeof setTimeout>;
}

interface SubscriptionEntry {
    request: TTransport.Request;
    subscription: RpcSubscription<any>;
    id: TTransport.SubscriptionId | null;
}

let lifecycleRequestId = -1;

export abstract class MessageBasedTransport extends class_EventEmitter implements TTransport.Transport {
    protected requests = new Map<string, { pending: PendingRequest, index: number }>();
    private subscriptions = new Map<TTransport.SubscriptionId, SubscriptionEntry>();
    private activeSubscriptions = new Set<SubscriptionEntry>();
    private generation = 0;

    protected abstract send(message: string): Promise<void>;
    protected onSubscriptionsChanged() {}
    protected onSubscriptionTimeout() {}

    constructor(protected optionsBase?: { url, timeout? }) {
        super();
    }

    request(req: TTransport.Request): Promise<TTransport.Response>
    request(req: TTransport.Request[]): Promise<TTransport.Response[]>
    request(req: TTransport.Request | TTransport.Request[])
    request(req: TTransport.Request | TTransport.Request[]): Promise<TTransport.Response | TTransport.Response[]> {
        const ids = Array.isArray(req) ? req.map(x => String(x.id)) : [String(req.id)];
        if (ids.length === 0) {
            return Promise.resolve([]);
        }
        if (new Set(ids).size !== ids.length || ids.some(id => this.requests.has(id))) {
            return Promise.reject(new Error('Duplicate pending RPC request ID'));
        }
        const pending: PendingRequest = {
            deferred: new class_Dfr(),
            ids,
            responses: Array.isArray(req) ? new Array(ids.length) : null,
            remaining: ids.length,
        };
        ids.forEach((id, index) => this.requests.set(id, { pending, index }));
        const timeoutMs = getRpcRequestTimeout(this.optionsBase);
        if (timeoutMs > 0) {
            pending.timeout = setTimeout(() => {
                this.clearRequest(pending);
                pending.deferred.resolve($rpc.createConnectionErrorResponse(new RpcRequestTimeoutError(timeoutMs, 'WebSocket RPC')));
                if (!Array.isArray(req) && req.method === 'eth_subscribe') {
                    // The peer may have allocated an ID whose acknowledgement was lost.
                    this.onSubscriptionTimeout();
                }
            }, timeoutMs);
        }
        const onFailure = (error: unknown) => {
            if (pending.remaining === 0) {
                return;
            }
            this.clearRequest(pending);
            if (error instanceof UnsupportedWebSocketConfigError) {
                pending.deferred.reject(error);
                return;
            }
            pending.deferred.resolve($rpc.createConnectionErrorResponse(new Error('WebSocket connection failed')));
        };
        try {
            this.send(JSON.stringify(req)).catch(onFailure);
        } catch (error) {
            onFailure(error);
        }
        return pending.deferred;
    }

    async subscribe<TResult = any>(req: TTransport.Request): Promise<RpcSubscription<TResult>> {
        // Each acquisition owns one RPC subscription; only the socket is shared.
        let request = JSON.parse(JSON.stringify(req)) as TTransport.Request;
        let generation = this.generation;
        let response = await this.request(request);
        let id = this.subscriptionId(response);
        if (generation !== this.generation) {
            throw this.subscriptionError({ code: 1006, message: 'WebSocket disconnected during subscription setup' });
        }
        let existing = this.subscriptions.get(id);
        if (existing != null) {
            // Some providers reuse an ID for identical requests. Retain the shared owner.
            return existing.subscription.retain(value => value);
        }
        let entry: SubscriptionEntry = { request, subscription: null, id };
        let subscription = new RpcSubscription<TResult>(id, this, undefined, () => this.releaseSubscription(entry));
        entry.subscription = subscription;
        this.subscriptions.set(id, entry);
        this.activeSubscriptions.add(entry);
        return subscription;
    }

    async unsubscribe(req: TTransport.Request & { method: 'eth_unsubscribe', params: [TTransport.SubscriptionId] }) {
        return this.releaseSubscription(this.subscriptions.get(req.params[0]));
    }

    private async releaseSubscription(entry: SubscriptionEntry) {
        if (entry == null || this.activeSubscriptions.delete(entry) === false) {
            return null;
        }
        let id = entry.id;
        if (id != null && this.subscriptions.get(id) === entry) {
            this.subscriptions.delete(id);
        }
        this.onSubscriptionsChanged();
        if (id != null) {
            let response = await this.request({
                id: lifecycleRequestId--, jsonrpc: '2.0', method: 'eth_unsubscribe', params: [id]
            });
            if (response.error != null) {
                throw this.subscriptionError(response.error, 'RPC rejected eth_unsubscribe');
            }
        }
        return entry.subscription;
    }

    protected get needsRestoration() {
        return [...this.activeSubscriptions].some(x => x.id == null);
    }

    protected get hasSubscriptions() {
        return this.activeSubscriptions.size > 0;
    }

    /** Invalidate routing before reporting the disconnect or scheduling restoration. */
    protected onDisconnected() {
        this.generation++;
        this.subscriptions.clear();
        this.failRequests($rpc.createConnectionErrorResponse(new Error('WebSocket disconnected')));
        for (let entry of this.activeSubscriptions) {
            entry.id = null;
            entry.subscription.setStatus('reconnecting');
            entry.subscription.error(this.subscriptionError('WebSocket disconnected; reconnecting'));
        }
    }

    /** Restores filters exactly. Reconnection does not recover missed notifications. */
    protected async restoreSubscriptions(): Promise<void> {
        let generation = this.generation;
        for (let entry of [...this.activeSubscriptions]) {
            if (entry.id != null || this.activeSubscriptions.has(entry) === false) {
                continue;
            }
            let response = await this.request({ ...entry.request, id: lifecycleRequestId-- });
            if (generation !== this.generation) {
                throw new Error('WebSocket disconnected during subscription restoration');
            }
            if (response.error != null) {
                let error = this.subscriptionError(response.error);
                if (response.error.code === 1006) {
                    throw error;
                }
                this.activeSubscriptions.delete(entry);
                entry.subscription.setStatus('unavailable');
                entry.subscription.error(error);
                continue;
            }
            let id: TTransport.SubscriptionId;
            try {
                id = this.subscriptionId(response);
            } catch (error) {
                this.activeSubscriptions.delete(entry);
                entry.subscription.setStatus('unavailable');
                entry.subscription.error(error);
                continue;
            }
            if (this.activeSubscriptions.has(entry) === false) {
                await this.request({ id: lifecycleRequestId--, jsonrpc: '2.0', method: 'eth_unsubscribe', params: [id] });
                continue;
            }
            entry.id = id;
            entry.subscription.id = id;
            this.subscriptions.set(id, entry);
            entry.subscription.setStatus('connected');
        }
    }

    protected onMessage(message: string) {
        const json = JSON.parse(message);
        if (!Array.isArray(json) && json.id == null && json.error != null) {
            this.failRequests(json);
            return;
        }
        for (const response of Array.isArray(json) ? json : [json]) {
            if (response.method === 'eth_subscription') {
                this.subscriptions.get(response.params.subscription)?.subscription.next(response.params.result);
                continue;
            }
            const entry = this.requests.get(String(response.id));
            if (entry == null) {
                continue;
            }
            const { pending, index } = entry;
            if (pending.responses != null) {
                if (pending.responses[index] != null) {
                    continue;
                }
                pending.responses[index] = response;
                if (--pending.remaining > 0) {
                    continue;
                }
            }
            this.clearRequest(pending);
            pending.deferred.resolve(pending.responses ?? response);
        }
    }

    private subscriptionError(error: unknown, fallback = 'RPC rejected eth_subscribe') {
        return RpcError.fromSubscription(error, fallback, this.optionsBase?.url);
    }

    private subscriptionId(response: TTransport.Response): TTransport.SubscriptionId {
        if (response.error != null) {
            throw this.subscriptionError(response.error);
        }
        let id = response.result;
        if (typeof id !== 'string' && typeof id !== 'number') {
            throw this.subscriptionError('RPC returned an invalid subscription ID');
        }
        return id;
    }

    private failRequests(response: TTransport.Response) {
        const requests = new Set([...this.requests.values()].map(x => x.pending));
        for (const pending of requests) {
            this.clearRequest(pending);
            pending.deferred.resolve(response);
        }
    }

    private clearRequest(pending: PendingRequest) {
        pending.remaining = 0;
        clearTimeout(pending.timeout);
        for (const id of pending.ids) {
            this.requests.delete(id);
        }
    }
}
