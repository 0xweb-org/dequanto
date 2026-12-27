import type { TEth } from 'dequanto/models/TEth';
import { $hex } from 'dequanto/utils/$hex';
import { sanitizeRpcMessage } from './RpcError';
import { getRpcRequestTimeout, RpcRequestTimeoutError, rpcRequestWithTimeout } from './transports/ITransport';

export interface RpcProbeOptions {
    url: string
    headers?: Record<string, string>
    /** Per-request timeout in milliseconds. Use zero to disable. */
    timeout?: number
}

interface LogIdentity {
    blockNumber: number | TEth.Hex
    logIndex: number | TEth.Hex
    transactionHash: string
    topics?: readonly string[]
    topic0?: string
}

export interface LogProbeOptions {
    address: TEth.Address | TEth.Address[]
    topics?: (TEth.Hex | TEth.Hex[] | null)[]
    fromBlock: number
    /** Each request starts at fromBlock. Defaults to 300, 500 and 1_000 blocks. */
    blockCounts?: readonly number[]
    /** Complete raw or indexed logs for the same filter over the largest range. */
    referenceLogs?: readonly LogIdentity[]
}

export interface LogProbeResult {
    host: string
    blocks: number
    fromBlock: number
    toBlock: number
    status?: number
    encoding?: string
    /** Uncompressed response body, including the JSON-RPC envelope. */
    bytes?: number
    /** Elapsed times from request start to headers, body and JSON parsing respectively. */
    headersMs?: number
    bodyMs?: number
    elapsedMs: number
    logs?: number
    duplicates?: number
    matchesReference?: boolean
    code?: number
    error?: string
}

/** Manual HTTP measurements without client pooling, pagination or automatic retries. */
export class RpcProbe {
    private readonly options: RpcProbeOptions;
    private readonly host: string;

    constructor(endpoint: string | RpcProbeOptions) {
        this.options = typeof endpoint === 'string' ? { url: endpoint } : endpoint;
        if (!URL.canParse(this.options?.url) || !/^https?:\/\//i.test(this.options.url)) {
            throw new Error('RpcProbe requires an HTTP or HTTPS endpoint');
        }
        this.host = new URL(this.options.url).hostname;
    }

    /**
     * Run sequentially, returning a diagnostic row even for a rejected range.
     * Reference matching compares block, log index, transaction hash and topic0
     * independently of response order. Without a reference, truncation is unknown.
     */
    async getLogs(options: LogProbeOptions): Promise<LogProbeResult[]> {
        const { fromBlock, blockCounts = [300, 500, 1_000] } = options;
        if (!Number.isSafeInteger(fromBlock) || fromBlock < 0) {
            throw new Error('fromBlock must be a non-negative integer');
        }
        for (const count of blockCounts) {
            if (!Number.isSafeInteger(count) || count < 1 || !Number.isSafeInteger(fromBlock + (count - 1))) {
                throw new Error('Expected positive integer block counts within the safe block range');
            }
        }
        const rows: LogProbeResult[] = [];
        for (const blocks of blockCounts) {
            const row: LogProbeResult = {
                host: this.host, blocks, fromBlock, toBlock: fromBlock + (blocks - 1), elapsedMs: 0,
            };
            const controller = new AbortController();
            const start = performance.now();
            try {
                await rpcRequestWithTimeout(
                    this.measure(options, row, rows.length + 1, start, controller.signal),
                    getRpcRequestTimeout(this.options), 'eth_getLogs', () => controller.abort()
                );
            } catch (error) {
                row.elapsedMs = Math.round(performance.now() - start);
                row.error = error instanceof RpcRequestTimeoutError ? error.message : 'HTTP request failed';
            }
            rows.push(row);
        }
        return rows;
    }

    private async measure(options: LogProbeOptions, row: LogProbeResult, id: number, start: number, signal: AbortSignal) {
        const filter = {
            address: options.address,
            topics: options.topics,
            fromBlock: $hex.ensure(row.fromBlock),
            toBlock: $hex.ensure(row.toBlock),
        };
        const response = await fetch(this.options.url, {
            method: 'POST', signal, redirect: 'error',
            headers: { 'Content-Type': 'application/json', ...this.options.headers },
            body: JSON.stringify({ jsonrpc: '2.0', id, method: 'eth_getLogs', params: [filter] }),
        });
        row.headersMs = Math.round(performance.now() - start);
        row.status = response.status;
        row.encoding = response.headers.get('content-encoding') ?? 'identity';
        const body = await response.arrayBuffer();
        row.bodyMs = Math.round(performance.now() - start);
        row.bytes = body.byteLength;
        let json;
        try {
            json = JSON.parse(new TextDecoder().decode(body));
        } catch {
            row.error = response.ok ? 'Invalid JSON response' : 'HTTP ' + response.status;
            return;
        } finally {
            row.elapsedMs = Math.round(performance.now() - start);
        }
        if (json?.error != null) {
            if (Number.isFinite(json.error.code)) {
                row.code = json.error.code;
            }
            row.error = sanitizeRpcMessage(json.error.message) || 'RPC rejected eth_getLogs';
            return;
        }
        if (!response.ok || json?.id !== id || !Array.isArray(json.result)) {
            row.error = response.ok ? 'Invalid eth_getLogs response' : 'HTTP ' + response.status;
            return;
        }
        const keys: string[] = json.result.map(logKey);
        row.logs = keys.length;
        row.duplicates = keys.length - new Set(keys).size;
        if (options.referenceLogs != null) {
            const expected = options.referenceLogs
                .filter(log => Number(log.blockNumber) >= row.fromBlock && Number(log.blockNumber) <= row.toBlock)
                .map(logKey).sort();
            keys.sort();
            row.matchesReference = keys.length === expected.length && keys.every((key, i) => key === expected[i]);
        }
    }
}

function logKey(log: LogIdentity) {
    return [Number(log.blockNumber), Number(log.logIndex), log.transactionHash, log.topic0 ?? log.topics?.[0]]
        .join(':').toLowerCase();
}
