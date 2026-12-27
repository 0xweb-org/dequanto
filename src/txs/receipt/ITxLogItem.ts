import { TAddress } from 'dequanto/models/TAddress';
import type { TEth } from 'dequanto/models/TEth';
import { TPlatform } from 'dequanto/models/TPlatform';
import { type TAbiItem } from 'dequanto/types/TAbi';

export interface ITxLogItem<TParams = { [name: string]: any }, TEventName = string> {
    // The overall unique Log ID based on blockNumber and logIndex
    id: number
    blockNumber: number
    /** Unix seconds. EventsIndexer interpolates missing timestamps between sampled blocks. */
    blockTimestamp?: number
    logIndex: number
    transactionHash: string
    address: TAddress
    event: TEventName
    /** Signature topic for non-anonymous events when available. */
    topic0?: TEth.Hex
    /** Original RPC log for `<unknown>` events. Both arguments and params are null in this case. */
    log?: TEth.Log
    arguments: {
        name?: string
        value: any
        /** Effective topic/data layout when decoded by $abi.decodeLog. */
        indexed?: boolean
    }[]
    params: TParams
}

export interface ITxLogItemDescriptor {
    abi: TAbiItem
    formatter: IKnownLogFormatter
}
export interface IKnownLogFormatter<TLogFormatted = any> {
    extract (log: ITxLogItem, platform: TPlatform): Promise<TLogFormatted>
}

export interface IAbiItemFormattable {
    abi: TAbiItem | string
    formatter: IKnownLogFormatter
}
