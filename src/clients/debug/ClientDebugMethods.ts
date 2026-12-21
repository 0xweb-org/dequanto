import { $bytecode } from 'dequanto/evm/utils/$bytecode';
import type { IWeb3ClientOptions } from '../interfaces/IWeb3Client';
import type { Web3Client } from '../Web3Client';
import { TAddress } from 'dequanto/models/TAddress'
import { $bigint } from 'dequanto/utils/$bigint';
import { $hex } from 'dequanto/utils/$hex';
import { TEth } from 'dequanto/models/TEth';
import { $array } from 'dequanto/utils/$array';
import { $date } from 'dequanto/utils/$date';
import { $number } from 'dequanto/utils/$number';


export class ClientDebugMethods {

    constructor (public client: Web3Client, public methods: IWeb3ClientOptions['debug'] ) {

    }

    getTransactionTrace (hash: string, config?: { withLog?: boolean }): Promise<TClientCallTrace> {
        return this.requestTransactionTrace(hash, {
            tracer: 'callTracer',
            ...(config != null ? { tracerConfig: config } : {}),
        });
    }

    /** Opcode logs with stack and memory enabled for nested call decoding. */
    getTransactionOpcodeTrace (hash: string): Promise<TClientDebugTraces> {
        return this.requestTransactionTrace(hash, {
            disableStack: false,
            disableMemory: false,
            enableMemory: true,
        });
    }

    private requestTransactionTrace (hash: string, options: object) {
        return this.client.pool.call(async web3 => {
            return web3.rpc.request({
                method: 'debug_traceTransaction',
                params: [ hash, options ]
            });
        }, {
            node: {
                traceable: true
            }
        });
    }

    setStorageAt (address: TAddress, location: string | number | bigint, buffer: TEth.Hex) {
        buffer = $hex.padBytes(buffer, 32);
        location = $hex.toHex(location);
        location = $hex.trimLeadingZerosFromNumber(location);
        return this.call('setStorageAt', address, location, buffer);
    }

    setCode (address: TAddress, buffer: TEth.Hex) {
        buffer = $bytecode.trimConstructorCode(buffer);
        return this.call('setCode', address, buffer);
    }

    /**
     * Mines a specified number of blocks at a given interval
     * @param blocks Number of blocks or amount of seconds parsed from a timespan, e.g. 1day, 5minutes, 3weeks, etc
     * @param intervalSeconds Default: 1 block in 1 second
     */
    mine (blocks?: number | bigint | string, intervalSeconds?: number | bigint) {
        if (typeof blocks ==='string') {
            blocks = $date.parseTimespan(blocks, { get: 's' });
        }
        let args = $array.trimEnd([ blocks, intervalSeconds ]);
        return this.call('mine', ...args);
    }

    setBalance (address: TAddress, amount: bigint | number | string) {
        if (typeof amount === 'bigint') {
            amount = $bigint.toHex(amount);
        }
        if (typeof amount === 'number') {
            amount = $number.toHex(amount);
        }
        return this.call('setBalance', address, amount);
    }

    reset (params?: { forking?: { jsonRpcUrl?, blockNumber? }}) {
        return this.call('reset', params);
    }

    impersonateAccount (address: TAddress) {
        return this.call('impersonateAccount', address);
    }
    stopImpersonatingAccount (address: TAddress) {
        return this.call('stopImpersonatingAccount', address);
    }

    snapshot (): Promise<number> {
        return this.call('snapshot');
    }

    revert (snapId: number) {
        return this.call('revert', snapId);
    }

    setAutomine (enabled: boolean) {
        return this.call('autoMine', enabled);
    }

    traceCall (data: TEth.TxLike, block?: number | string | 'latest', params?: {
        disableMemory?: boolean
        disableStack?: boolean
        disableStorage?: boolean
    }): Promise<TClientDebugTraces> {
        return this.call('traceCall', data, block ?? 'latest', params);
    }

    private call(method: keyof typeof this.methods, ...args: any[]) {
        let meta = this.methods?.[method];
        if (meta?.call == null) {
            throw new Error(`RPC method for ${method} is not configured in ${this.client.platform}`);
        }
        return this.client.pool.call(web3 => {
            return web3.rpc.request({
                method: meta.call,
                params: args
            });
        })
    }
}


/** Native callTracer response. Logs are omitted unless explicitly requested. */
export type TClientCallTrace = {
    type: 'CALL' | 'STATICCALL' | 'DELEGATECALL' | 'CALLCODE' | 'CREATE' | 'CREATE2' | 'SELFDESTRUCT'
    from?: TEth.Address
    to?: TEth.Address
    value?: TEth.Hex
    gas?: TEth.Hex
    gasUsed?: TEth.Hex
    input?: TEth.Hex
    output?: TEth.Hex
    error?: string
    revertReason?: string
    calls?: TClientCallTrace[]
    logs?: {
        address: TEth.Address
        topics: TEth.Hex[]
        data: TEth.Hex
        /** Number of completed sibling subcalls before this event. */
        position?: number | TEth.Hex
    }[]
};

export type TClientDebugTraces = {
    /** Provider-reported total transaction gas used. */
    gas?: number
    failed?: boolean
    returnValue?: TEth.Hex
    structLogs?: {
        depth: number
        gas: number
        gasCost: number
        error?: string
        op: string
        pc: number
        memory?: string[]
        stack?: string[]
    }[]
}
