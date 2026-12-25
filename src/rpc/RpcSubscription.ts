import { SubjectStream } from 'dequanto/class/SubjectStream';
import { Subscription } from 'dequanto/class/Subscription';
import { TEth } from 'dequanto/models/TEth';
import { TTransport } from './transports/ITransport';

/**
 * connected: RPC acknowledged; reconnecting: retrying the connection/subscription;
 * unavailable: RPC permanently rejected restoration; closed: this handle was released.
 */
export type RpcSubscriptionStatus = 'connected' | 'reconnecting' | 'unavailable' | 'closed';

export interface RpcSubscriptionOptions {
    /** Cancels setup and releases the handle if aborted after setup. */
    signal?: AbortSignal;
}

export class RpcSubscription<T> extends SubjectStream<T> implements TTransport.Subscription<T> {
    private status: RpcSubscriptionStatus = 'connected';
    private connectionStatus: RpcSubscriptionStatus = 'connected';
    private statusListeners = new Set<(status: RpcSubscriptionStatus) => void>();
    private releasePromise: Promise<boolean>;
    private cleanup: () => void;
    private release: () => Promise<any>;
    private owners = 1;
    private replayLatest = false;
    private ownerReleased = false;
    private dependents = new Set<RpcSubscription<any>>();

    constructor(public id: TTransport.SubscriptionId, public transport: TTransport.Transport, mapper?: (value) => T, release?: () => Promise<any>) {
        super();
        this._mapper = mapper;
        this.release = release;
    }

    /** Immediately reports the current status. Returns a listener-removal function. */
    onStatus(callback: (status: RpcSubscriptionStatus) => void): () => void {
        if (this.status !== 'closed') {
            this.statusListeners.add(callback);
        }
        callback(this.status);
        return () => this.statusListeners.delete(callback);
    }

    /** @internal Transport lifecycle notification. */
    setStatus(status: RpcSubscriptionStatus) {
        if (this.replayLatest && status === 'reconnecting') {
            this.value = undefined;
        }
        this.connectionStatus = status;
        for (let dependent of this.dependents) {
            dependent.id = this.id;
            dependent.setStatus(status);
        }
        this.publishStatus(status);
    }

    private publishStatus(status: RpcSubscriptionStatus) {
        if (this.status === 'closed' || this.status === status) {
            return;
        }
        this.status = status;
        for (let listener of [...this.statusListeners]) {
            listener(status);
        }
        if (status === 'closed') {
            this.statusListeners.clear();
        }
    }

    override next(value: T) {
        for (let dependent of this.dependents) {
            dependent.next(this._mapper?.(value) ?? value);
        }
        if (this.canceled === false) {
            super.next(value);
        }
    }

    override error(error: any) {
        for (let dependent of this.dependents) {
            dependent.error(error);
        }
        if (this.canceled === false) {
            this._error = error;
            this.dispatch(1, error);
            this._events?.emit('error', error);
        }
    }

    override onValue(value: T) {
        if (this.canceled) {
            return;
        }
        this.value = this._mapper?.(value) ?? value;
        this._error = undefined;
        this.dispatch(0, this.value);
        this._events?.emit('data', this.value);
    }

    private dispatch(index: 0 | 1, value: any) {
        for (let row of [...this._cbs]) {
            if (this.canceled || this._cbs.includes(row) === false) {
                continue;
            }
            if (row[2]?.once) {
                this._cbs.splice(this._cbs.indexOf(row), 1);
            }
            let callback = row[index];
            callback?.(value);
        }
    }

    /** Only newHeads replays the latest header, and only to the new listener. */
    override subscribe(cb: (x: T) => void, onError?: (error: any) => void, once?) {
        if (this.canceled === false) {
            let replay = this.replayLatest && this.value !== undefined && this.status === 'connected';
            if (!replay || once !== true) {
                this._cbs.push([cb, onError, once === true ? { once: true } : null]);
            }
            if (replay) {
                cb(this.value);
            }
        }
        return new Subscription(this, cb);
    }

    map(mapper: (x: T) => any): RpcSubscription<T> {
        if (this.canceled) {
            throw new Error('Subscription is closed');
        }
        return this.retain(mapper);
    }

    /** @internal Acquires another owner when the provider shares a subscription ID. */
    retain(mapper: (x: T) => any): RpcSubscription<T> {
        this.owners++;
        return RpcSubscription.createMapping(this, this.transport, mapper, () => this.releaseOwner(), this.replayLatest);
    }

    /**
     * With a callback: removes that callback only.
     * Without a callback: releases this handle, awaiting RPC cleanup once.
     * Mapped handles retain the underlying subscription until all owners release it.
     */
    override unsubscribe(cb?: Function): Promise<boolean> {
        if (cb != null) {
            this._cbs = this._cbs.filter(row => row[0] !== cb);
            return Promise.resolve(true);
        }
        if (this.ownerReleased === false) {
            this.ownerReleased = true;
            this.canceled = true;
            this._cbs = [];
            this._events = null;
            this.publishStatus('closed');
            return this.releaseOwner();
        }
        return this.releasePromise ?? Promise.resolve(true);
    }

    private releaseOwner(): Promise<boolean> {
        if (--this.owners > 0) {
            return Promise.resolve(true);
        }
        this.canceled = true;
        this._cbs = [];
        this.cleanup?.();
        this.publishStatus('closed');
        this.releasePromise = Promise.resolve().then(async () => {
            if (this.release != null) {
                await this.release();
            } else {
                await this.transport.unsubscribe({
                    id: Date.now(),
                    jsonrpc: '2.0',
                    method: 'eth_unsubscribe',
                    params: [this.id]
                });
            }
            return true;
        });
        return this.releasePromise;
    }

    static createMapping<T>(
        subscription: TTransport.Subscription<any>,
        transport: TTransport.Transport,
        mapper: (x: any) => any,
        release?: () => Promise<any>,
        replayLatest = false
    ): RpcSubscription<T> {
        let stream = new RpcSubscription<T>(subscription.id, transport, mapper);
        stream.replayLatest = replayLatest;
        if (subscription instanceof RpcSubscription) {
            subscription.dependents.add(stream);
            stream.setStatus(subscription.connectionStatus);
            stream.cleanup = () => subscription.dependents.delete(stream);
        } else {
            subscription.subscribe(stream.next, stream.error);
            let offStatus = subscription.onStatus?.(status => {
                stream.id = subscription.id;
                stream.setStatus(status);
            });
            stream.cleanup = () => {
                subscription.unsubscribe(stream.next);
                offStatus?.();
            };
        }
        stream.release = release ?? (() => Promise.resolve(subscription.unsubscribe()));
        return stream;
    }
}

export type RpcLogFilterOptions = {
    address?: TEth.Address | TEth.Address[]
    topics?: (TEth.Hex | null | TEth.Hex[])[]
}
