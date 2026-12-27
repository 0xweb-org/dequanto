import { $rpc } from '../$rpc';
import { RpcSubscription } from '../RpcSubscription';
import { getRpcRequestTimeout, RequestError, rpcRequestWithTimeout, TTransport } from './ITransport';

export class HttpTransport implements TTransport.Transport {

    public id: string;

    constructor(private options: TTransport.Options.Http) {
        this.id = this.options.url;
    }


    async request (req: TTransport.Request | TTransport.Request[]) {
        const controller = new AbortController();
        const externalSignal = this.options.signal;
        const onExternalAbort = () => controller.abort(externalSignal.reason);
        if (externalSignal?.aborted) {
            onExternalAbort();
        } else {
            externalSignal?.addEventListener('abort', onExternalAbort, { once: true });
        }
        try {
            return await rpcRequestWithTimeout(
                this.send(req, controller.signal),
                getRpcRequestTimeout(this.options),
                `${this.options.url}: HTTP`,
                () => controller.abort()
            );
        } catch (error) {
            return $rpc.createConnectionErrorResponse(error, this.options);
        } finally {
            externalSignal?.removeEventListener('abort', onExternalAbort);
        }
    }

    private async send(req: TTransport.Request | TTransport.Request[], signal: AbortSignal) {
        const body = JSON.stringify(req);
        const { url, headers: configuredHeaders, timeout, ...fetchOptions } = this.options;
        const headers = {
            'Content-Type': 'application/json',
            ...configuredHeaders
        };
        for (const key in headers) {
            if (typeof headers[key] === 'function') {
                headers[key] = await headers[key]({ body });
            }
        }
        signal.throwIfAborted();
        const resp = await fetch(url, { ...fetchOptions, method: 'POST', body, headers, signal });
        const data = /json/.test(resp.headers.get('Content-Type'))
            ? await resp.json()
            : await resp.text();
        if (!resp.ok) {
            throw new RequestError({ data, status: resp.status, url });
        }
        return data;
    }

    async subscribe(req: TTransport.Request): Promise<RpcSubscription<any>> {
        throw new Error(`(subscribe) Polling is not implemented for HttpTransport`);
    }
    unsubscribe(req: TTransport.Request & { method: 'eth_unsubscribe'; params: [TTransport.SubscriptionId]; }): Promise<TTransport.Subscription<any>> {
        throw new Error(`(unsubscribe) Polling is not implemented for HttpTransport`);
    }
}
