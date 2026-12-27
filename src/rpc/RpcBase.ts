import { RpcTransport } from './transports/RpcTransport';
import { HttpTransport } from './transports/HttpTransport';
import { WsTransport } from './transports/WsTransport';
import { MessageBasedTransport } from './transports/MessageBasedTransport';
import { RpcError } from './RpcError';
import { getRpcRequestTimeout, rpcRequestWithTimeout, TTransport } from './transports/ITransport';
import { RpcSubscription } from './RpcSubscription';
import { $rpc } from './$rpc';
import { RpcFunction } from './RpcFunction';
import { $array } from 'dequanto/utils/$array';
import { $hex } from 'dequanto/utils/$hex';

let ID = 0;

export abstract class RpcBase {

    protected _transport: TTransport.Transport;
    private requestTimeout: number;

    public fns = {} as {
        [name: string]: (...params) => Promise<any>
    };

    constructor (protected transportInfo?: TTransport.Options.Any) {
        this._transport = RpcTransport.create(this.transportInfo);
        this.requestTimeout = getRpcRequestTimeout(this.transportInfo);
    }

    async request <TResult = any> (req: TRpc.IRpcAction): Promise<TResult> {
        let body = this._wrapBody(req);
        let resp = await this.requestWithTimeout(this._transport.request(body), req.method);
        if ('error' in resp) {
            let params = { ...(req.params ?? {}) };
            for (let key in params) {
                let val = params[key];
                if (typeof val === 'string' && val.length > 200) {
                    params[key] = val.substring(0, 100) + '....' + val.slice(-100);
                }
            }

            throw new RpcError(resp.error, `${this._transport.id} | ${req.method} ${JSON.stringify(req.params)}`);
        }
        let result = this._unwrapBody(resp);
        return this._deserialize(req.method, result);
    }

    async batch (arr: TRpc.IRpcAction[], options?: {
        allowErrors?: boolean
    }): Promise<any[]> {
        let body = arr.map(req => this._wrapBody(req));
        const response = await this.requestBatch(body);
        if (!Array.isArray(response)) {
            if (response?.error != null && (body.length !== 1 || response.id == null)) {
                throw new RpcError(response.error);
            }
            if (body.length !== 1 || response == null || typeof response !== 'object' || !('result' in response || 'error' in response)) {
                throw new Error('RpcBatch: invalid response, expected an array');
            }
        }
        const byId = new Map<string, TTransport.Response>();
        for (const item of Array.isArray(response) ? response : [response]) {
            if (item?.id == null) {
                throw new Error('RpcBatch: missing response ID');
            }
            const id = String(item.id);
            if (byId.has(id)) {
                throw new Error(`RpcBatch: duplicate response ID ${id}`);
            }
            byId.set(id, item);
        }
        const ordered = body.map(request => {
            const item = byId.get(String(request.id));
            if (item == null) {
                throw new Error(`RpcBatch: missing response for ID ${request.id} (${request.method})`);
            }
            return item;
        });
        if (byId.size !== body.length) {
            throw new Error('RpcBatch: unexpected response ID');
        }
        return ordered.map((resp, i) => {
            let req = arr[i];
            if ('error' in resp) {
                if (options?.allowErrors) {
                    return {
                        error: new Error(resp.error.message),
                        request: req
                    };
                }
                throw new RpcError(resp.error, `BatchRequest ${i + 1}/${arr.length} (${req.method} ${JSON.stringify(req.params)})`);
            }
            let result = this._unwrapBody(resp);
            return this._deserialize(req.method, result);
        });
    }

    extend (rpcInfos: {
        name: string
        call: string
        params?: any[]
        output?: any
    }[]) {
        rpcInfos.forEach(rpcInfo => {
            let fn = new RpcFunction(this, {
                ...rpcInfo,
                schemas: this.returnSchemas?.schemas
            });
            this.fns[rpcInfo.name] = fn.caller();
        });
    }



    protected async subscribe <TReturn = any> (req: TRpc.IRpcAction): Promise<RpcSubscription<TReturn>> {
        let body = this._wrapBody(req);
        let pending = this._transport.subscribe<TReturn>(body);
        let subscription: TTransport.Subscription<TReturn>;
        try {
            subscription = await rpcRequestWithTimeout(pending, this.requestTimeout, 'RPC subscription');
        } catch (error) {
            // Custom transports may acknowledge after the public setup timeout.
            pending.then(async late => {
                await late.unsubscribe();
            }).catch(() => {});
            throw error;
        }


        let type = req.params[0];
        return RpcSubscription.createMapping<TReturn>(
            subscription,
            this._transport,
            x => this._deserialize(`${req.method}.${type}`, x),
            undefined,
            type === 'newHeads'
        );
    }

    private _wrapBody (req: TRpc.IRpcAction): TTransport.Request
    private _wrapBody (req: TRpc.IRpcAction | TRpc.IRpcAction[]): TTransport.Request | TTransport.Request[] {
        if (Array.isArray(req)) {
            return req.map(x => this._wrapBody(x));
        }
        if (req.params?.length > 0) {
            if (req.params[req.params.length - 1] == null) {
                req.params = $array.trimEnd(req.params);
            }
            for (let i = 0; i < req.params.length; i++) {
                let x = req.params[i];
                if (typeof x === 'bigint' || typeof x === 'number') {
                    req.params[i] = $hex.ensure(x);
                }
            }
        }
        return {
            id: ID++,
            jsonrpc: '2.0',
            method: req.method,
            params: req.params
        };
    }
    private _unwrapBody (resp: any): any {
        return RpcBase.unwrapBody(resp);
    }
    private requestBatch(body: TTransport.Request[]): Promise<TTransport.Response | TTransport.Response[]> {
        const pending = this._transport.request(body);
        // Built-in transports own the deadline so they can abort HTTP or clear pending WebSocket IDs.
        if (this._transport instanceof HttpTransport || this._transport instanceof WsTransport || this._transport instanceof MessageBasedTransport) {
            return pending;
        }
        return this.requestWithTimeout(pending, `batch (${body.length})`);
    }
    private requestWithTimeout<T> (promise: PromiseLike<T>, method: string): Promise<T> {
        return rpcRequestWithTimeout(promise, this.requestTimeout, `${this._transport.id ?? 'RPC'}: ${method}`);
    }
    private _deserialize (method: string, result: any) {
        let { methods, schemas } = this.returnSchemas;
        let schema = methods[method];
        if (method === 'eth_subscribe.newHeads') {
            schema = 'Block';
        }
        if (schema in schemas) {
            schema = schemas[schema];
        }
        if (schema == null || result == null) {
            return result;
        }
        return $rpc.deserialize(result, schema, this.returnSchemas?.schemas);
    }


    protected abstract returnSchemas

    static unwrapBody (resp: any) {
        return resp.result;
    }
}



export namespace TRpc {
    export interface IRpc {
        request <TResult = any> (req: IRpcAction): Promise<TResult>;
    }
    export interface IRpcAction {
        // from?: TEth.Address
        // to?: TEth.Address

        method: string
        params?: any[]

        //value?: bigint | TEth.Hex
    }

}
