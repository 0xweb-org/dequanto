import { $array } from 'dequanto/utils/$array';
import { TTransport } from './transports/ITransport';
import { TEth } from 'dequanto/models/TEth';

export class RpcError extends Error {
    code: number
    data: TEth.Hex

    /** Hostname of the selected endpoint, without credentials, port, path or query. */
    rpcHost?: string;

    static fromSubscription(error: unknown, fallback = 'RPC subscription failed', endpoint?: string): RpcError {
        let source = error as { code?: number, message?: unknown };
        let code = Number.isFinite(source?.code) ? source.code : undefined;
        let message = typeof error === 'string' ? error : source?.message;
        if (code === 1006) {
            fallback = 'WebSocket subscription connection failed or timed out';
        }
        let host = getRpcHost(endpoint);
        // The transport may already have attached the hostname before the client catches it.
        let suffix = host == null ? '' : ` [${host}]`;
        if (suffix && error instanceof RpcError && error.rpcHost === host && error.message.endsWith(suffix)) {
            message = error.message.slice(0, -suffix.length);
        }
        let result = new RpcError({ code, message: (sanitizeRpcMessage(message) || fallback) + suffix });
        result.rpcHost = host;
        return result;
    }

    constructor (json: { code: number, message: string, data?: { message?, data? } }, ctx?: string | TTransport.Request) {
        let message = json.data?.message ?? json.message;
        if (ctx != null) {
            if (typeof ctx !== 'string') {
                ctx = `(${ctx.method} ${JSON.stringify(ctx.params)})`;
            }
            message = `${message} ${ctx}`;
        }
        super(message);
        this.code = json.code;
        this.data = json.data?.data;
        //> utils.cleanStack(this);
    }
}


function getRpcHost(endpoint?: string): string | undefined {
    if (typeof endpoint !== 'string' || !/^(?:wss?|https?):\/\//i.test(endpoint)) {
        return;
    }
    try {
        return new URL(endpoint).hostname;
    } catch {
        // Never fall back to displaying an unparsed endpoint.
        return;
    }
}

/** Strip endpoint paths and queries, then discard any appended request or credential dump. */
export function sanitizeRpcMessage(message: unknown): string {
    if (typeof message !== 'string') {
        return '';
    }
    let diagnostic = message.replace(/\b(?:https?|wss?):\/\/[^\s"<>]+/gi, '[redacted]');
    let context = /[\r\n{]|\(?\beth_(?:un)?subscribe\s*\[|\[\s*(?:["'{\[]|\])|\b(?:params|request|headers|data|transport)\s*[:=]/i;
    let credential = /\b(?:(?:proxy-)?authorization|(?:x-)?api[-_ ]?key|(?:access[-_ ]?)?token|(?:client[-_ ]?)?secret|password|passwd|user(?:name)?|credentials?|key|cookie)["']?\s*[:=]/i;
    let auth = /\bbearer\s+\S+|\bbasic\s+[a-z0-9+/]{8,}={0,2}|(?:^|\s)[^\s:@]+:[^\s@]+@/i;
    let apiKey = /\b(?:x-)?api[-_ ]?key\s+(?:["']|[a-z0-9_-]{16,})/i;
    // Keep only the prefix so quoted values, multi-word secrets and nested data stay private.
    for (let pattern of [context, credential, auth, apiKey]) {
        diagnostic = diagnostic.split(pattern, 1)[0];
    }
    diagnostic = diagnostic.trim();
    return diagnostic === '[redacted]' ? '' : diagnostic;
}

namespace utils {
    export function cleanStack (err: Error) {
        let stack = err.stack;
        let lines = stack.split('\n');
        let rmStart =  $array.findIndex(lines, line => /^\s*(at)?\s*Rpc/.test(line));
        let rmEnd = $array.findIndex(lines, line => /^\s*(at)?\s*Rpc(Contract?)\.request/.test(line));

        lines = [
            ...lines.slice(0, rmStart),
            ...lines.slice(rmEnd + 1),
        ];

        Object.defineProperty(err, 'stack', {
            value: lines.join('\n'),
        });
    }
}
