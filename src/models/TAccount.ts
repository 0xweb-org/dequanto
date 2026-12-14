import type { RpcTypes } from 'dequanto/rpc/Rpc'
import { TAddress } from './TAddress';
import { TEth } from './TEth';
import { TPlatform } from './TPlatform';

export interface IAccount {
    type?: 'eoa'
        | 'safe'
        | 'erc4337'
        | 'timelock'
        | 'impersonated'
        | 'zodiac'
        | 'intent'
    name?: string
    platform?: TPlatform

    address?: TAddress
    key?: TEth.Hex | `p${1 | 2}:0x${string}`;
}

export interface IAccountTx extends IAccount {
    value?: number | string | bigint;
}

/** An account for recording transaction intents for external review and submission. */
export interface IntentAccount extends IAccount {
    type: 'intent'
}


export interface EoAccount extends IAccount {
    type?: 'eoa' | 'impersonated'
    key?: TEth.Hex | `p${1 | 2}:0x${string}`
    /** Custom web3 signer or name of a globally registered signing handler. */
    signer?: IRpcSigner | string
}

interface IRpcSigner {
    eth_sign (account: TEth.Address, data: TEth.Hex): Promise<TEth.Hex>
    eth_signTransaction (tx: TEth.TxLike): Promise<TEth.Hex>
    eth_signTypedData_v4 (address: TEth.Address, typedData: Partial<RpcTypes.TypedData>): Promise<TEth.Hex>
    personal_sign (challenge: string, address: TEth.Address): Promise<TEth.Hex>
}

export interface SafeAccount extends IAccount {
    type: 'safe'
    provider?: 'gnosis'

    // Safe account must include platform information
    platform: TPlatform

    /**
     * @deprecated backcomp. Use `address` prop
     */
    safeAddress?: TAddress

    operator: EoAccount

    owners?: (string | EoAccount)[]
    threshold?: number
}

export interface Erc4337Account extends IAccount {
    type: 'erc4337'
    provider?: 'default' | string

    // Erc4337 account must include platform information
    platform: TPlatform

    operator: EoAccount
}

export interface TimelockAccount extends IAccount {
    type: 'timelock'
    provider?: 'default' | string

    // Erc4337 account must include platform information
    platform: TPlatform

    operator: IAccount
}

export interface ZodiacAccount extends IAccount {
    type: 'zodiac'
    platform: TPlatform
    /** Zodiac Roles Modifier address, not the Safe/avatar address. */
    address: TAddress
    operator: EoAccount
    /** Roles v2 bytes32 role key. */
    roleKey: TEth.Hex
}

export type TAccount = string | IAccount | EoAccount | SafeAccount | Erc4337Account | ZodiacAccount | IntentAccount;
