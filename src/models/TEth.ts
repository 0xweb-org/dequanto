import type { IntentAccount as TIntentAccount, ZodiacAccount as TZodiacAccount } from './TAccount';
import type { RpcTypes } from 'dequanto/rpc/Rpc'
import { TPlatform } from './TPlatform'

export namespace TEth {
    export type Hex = `0x${string}`
    export type HexRaw = `${string}`
    export type Address = `0x${string}`
    export type BufferLike = Hex | Uint8Array

    export interface Block<TxType extends Hex | Partial<TxSigned> = Hex | Partial<TxSigned>> {
        hash: Hex
        parentHash: Hex
        sha3Uncles: Hex
        miner: Address
        stateRoot: Hex
        transactionsRoot: Hex
        receiptsRoot: Hex
        logsBloom: Hex
        difficulty: bigint
        number: number
        gasLimit: bigint
        gasUsed: bigint
        timestamp: number
        extraData: Hex
        mixHash: Hex
        nonce: Hex
        totalDifficulty: bigint
        baseFeePerGas: bigint
        withdrawalsRoot: Hex
        size: bigint
        transactions: TxType[]
        /* Withdrawals */
        withdrawals: {
            index: bigint
            validatorIndex: bigint
            address: Address
            amount: bigint
        }[]
        /* Uncles */
        uncles: Hex[]
    }

    export interface Tx {
        type?: 0 | 1 | 2 | number

        hash?: Hex
        blockNumber?: number

        nonce: number
        to?: Address
        from?: Address
        gas?: bigint
        value?: bigint

        input?: Hex
        data?: Hex

        gasPrice?: bigint
        maxPriorityFeePerGas?: bigint
        maxFeePerGas?: bigint
        accessList?: AccessListItem[]
        chainId: number
    }
    export type TxLike = DataLike<Tx>

    export interface TxSigned extends Tx {
        yParity?: number
        v?: number
        r: Hex
        s: Hex
    }

    export interface TxReceipt {
        status: 0 | 1 | number
        transactionHash: Hex
        transactionIndex: bigint
        blockHash: Hex
        blockNumber: number
        from: Address
        to: Address
        contractAddress?: Address
        cumulativeGasUsed: bigint
        gasUsed: bigint
        effectiveGasPrice: bigint
        logs: Log[]
        logsBloom: Hex
        events?: {
            [eventName: string]: EventLog
        }
    }

    export interface EventLog {
        event: string
        address: Address
        returnValues: any
        logIndex: number
        transactionIndex: number
        transactionHash: Hex
        blockHash: Hex
        blockNumber: number
        raw?: {
            data: string
            topics: any[]
        }

        params?: Record<string, any>
        block?: { number: number; date: string }
    }

    export interface Log {
        /** True for a log removed by a chain reorganization. */
        removed?: boolean
        address: Address
        data: Hex
        topics: Hex[]
        logIndex: number
        transactionIndex: number
        transactionHash: Hex
        blockHash: Hex
        blockNumber: number
        /** Unix timestamp in seconds, when supplied by the RPC. */
        blockTimestamp?: number
    }

    export interface AccessListItem {
        address: Address
        storageKeys: Hex[]
    }


    export type Platform = 'eth'
        | 'eth:goerli'
        | 'bsc'
        | 'polygon'
        | 'arbitrum'
        | 'xdai'
        | 'boba'
        | 'hardhat'
        | 'optimism'
        | 'avalanche'
        | string;


    export interface IAccount {
        type?: 'eoa' | 'safe' | 'erc4337' | 'timelock' | 'impersonated' | 'zodiac' | 'intent'
        name?: string
        address?: Address
        platform?: Platform
    }

    export interface EoAccount extends IAccount {
        type?: 'eoa' | 'impersonated'
        key?: TEth.Hex | `p${1 | 2}:0x${string}`;
        /** Custom web3 signer or name of a globally registered signing handler. */
        signer?: IRpcSigner | string
    }

    export interface IRpcSigner {
        eth_sign (account: TEth.Address, data: TEth.Hex): Promise<TEth.Hex>
        eth_signTransaction (tx: TEth.TxLike): Promise<TEth.Hex>
        eth_signTypedData_v4 (address: TEth.Address, typedData: Partial<RpcTypes.TypedData>): Promise<TEth.Hex>
        personal_sign (challenge: string, address: TEth.Address): Promise<TEth.Hex>
    }

    export interface ZodiacAccount extends TZodiacAccount {}

    export interface IntentAccount extends TIntentAccount {}

    export interface SafeAccount extends IAccount {
        type: 'safe'
        provider?: 'gnosis'

        // Safe account must include platform information
        platform: TPlatform

        /**
         * @deprecated backcomp. Use `address` prop
         */
        safeAddress?: Address

        operator: EoAccount
    }

    export interface Erc4337Account extends IAccount {
        type: 'erc4337'
        provider?: 'default' | string

        // Erc4337 account must include platform information
        platform: TPlatform

        operator: EoAccount
    }

    export type DataLike<T> = {
        [P in keyof T]?: T[P] extends bigint
        ? bigint | number | string | TEth.Hex
        : (T[P] extends number
            ? number | TEth.Hex | bigint
            : (T[P] extends []
                ? DataLike<T[P][0]>[]
                : DataLike<T[P]>
            )
        );
    }

    export namespace Abi {
        export type Type = 'function' | 'constructor' | 'event' | 'error' | 'fallback' | 'receive';
        export type StateMutabilityType = 'constant' | 'pure' | 'view' | 'nonpayable' | 'payable';

        export interface Item {
            anonymous?: boolean;
            constant?: boolean;
            inputs?: Input[];
            name?: string;
            outputs?: Output[];
            payable?: boolean;
            stateMutability?: StateMutabilityType;
            type: Type;
            gas?: number;

            signature?: string
        }

        export interface Input {
            name?: string;
            type: string;
            indexed?: boolean;
            components?: Input[];
            internalType?: string;
        }

        export interface Output {
            name?: string;
            type: string;
            components?: Output[];
            internalType?: string;
        }
    }
}


