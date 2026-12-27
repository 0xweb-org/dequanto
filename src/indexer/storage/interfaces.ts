import type { IStorageStreamOptions } from 'dequanto/json/JsonArrayMultiStore'
import { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem'

export type TEventsIndexerItem = ITxLogItem<any> & {
    filterKey?: string
}

export type TEventsIndexerMeta = {
    /** Full topic0, '*' for wildcard scans, or a legacy event name. */
    event: string
    lastBlock: number
    filterKey?: string
    ranges?: [number, number][]
}

export interface IEventsIndexerStore {
    upsertMany(logs: TEventsIndexerItem[]): Promise<TEventsIndexerItem[]>
    removeMany(logs: TEventsIndexerItem[]): Promise<any>

    fetch (options?: {
        fromBlock?: number
        toBlock?: number
    }): Promise<TEventsIndexerItem[]>

    /** Ordered batches over [fromBlock, toBlock). */
    fetchStream?(options?: IStorageStreamOptions & {
        fromBlock?: number
        toBlock?: number
    }): AsyncIterable<TEventsIndexerItem[]>

    merge (store: IEventsIndexerStore): Promise<any>
}

export interface IEventsIndexerMetaStore {
    upsertMany(meta: TEventsIndexerMeta[]): Promise<TEventsIndexerMeta[]>
    fetch (): Promise<TEventsIndexerMeta[]>
    removeMany(meta: TEventsIndexerMeta[]): Promise<any>
}
