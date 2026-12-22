import alot from 'alot';
import { $abi } from 'dequanto/abi/$abi';
import { $abiCoder } from 'dequanto/abi/$abiCoder';
import { TClientDebugTraces, TClientCallTrace } from 'dequanto/clients/debug/ClientDebugMethods';
import { TEth } from 'dequanto/models/TEth';
import { $abiUtils } from './$abiUtils';
import { $bigint } from './$bigint';
import { $hex } from 'dequanto/utils/$hex';
import { $color, ColorData } from './$color';
import { $contract } from './$contract';
import { $abiProvider } from './$abiProvider';
import type { Web3Client } from 'dequanto/clients/Web3Client';

export namespace $traces {

    type TStructLog = TClientDebugTraces['structLogs'][0];
    type TAbiMeta = {
        name?: string
        contractName?: string
        abi: TEth.Abi.Item[]
    };
    type TTraceEvent = {
        address?: TEth.Address
        call?: TCall
        index: number
        op: string
        topics: TEth.Hex[]
        data: TEth.Hex
        label?: string
    };

    type TTraceFrame = {
        id: number
        parentId: number | null
        depth: number
        start: number
        end: number
        callSite: number | null
        callOp: string
        to: TEth.Address | null
        value: string | number | bigint | null
        input: TEth.Hex | null
        selector: TEth.Hex | null
        output: TEth.Hex | null
        gasUsed?: string | null
        children: TTraceFrame[]
        events: TTraceEvent[]
        failed?: boolean
        error?: string
        exitOp?: string
        label?: string
    };

    const CALL_OPS = new Set([ 'CALL', 'STATICCALL', 'DELEGATECALL', 'CALLCODE' ]);
    const FAILURE_OPS = new Set([ 'REVERT', 'INVALID' ]);

    /**
     * EVENT leaves use method for the event name (or raw topic/opcode), to for the
     * emitter, and args for decoded values. input mirrors data; return and gasUsed
     * are null. Their failed flag is false: inspect ancestor calls for rollback.
     * Opcode events may belong to reverted execution; native providers may omit them.
     */
    export type TCall = {
        type: TClientCallTrace['type'] | 'EVENT'
        /** Raw log payload, present on EVENT entries even when ABI decoding is unavailable. */
        topics?: TEth.Hex[]
        data?: TEth.Hex
        /**
         * Gas consumed, including subcalls, as a JSON-safe decimal string; null when unavailable.
         * Native traces preserve the provider's gasUsed. Opcode roots prefer the provider's
         * transaction gas total (including intrinsic gas and its refund accounting); otherwise
         * opcode frames use execution gas before refunds. Creation frames require a provider
         * total because opcode logs do not include code-deposit costs.
         */
        gasUsed: string | null
        to: TEth.Address | null
        method: string | null
        args: Record<string, any> | null
        return: any
        abi: TEth.Abi.Item | null
        failed: boolean
        error?: string
        /** Subcalls and EVENT leaves in execution order; missing native log positions sort after subcalls. */
        calls: TCall[]
        input: TEth.Hex | null
    };

    export type TTraceParams = {
        tx: TEth.TxLike
        traces: TClientDebugTraces
        getABI (contract: TEth.Address): Promise<TAbiMeta>
        color?: boolean
        shortAddress?: boolean
        addresses?: Record<TEth.Address, string>
    };

    export type TTraceResult = {
        call: TCall
        formatted: string
    };

    export type TLoadTransactionParams = Omit<TTraceParams, 'tx' | 'traces' | 'getABI'>
        & Partial<Pick<TTraceParams, 'getABI'>>
        & {
            hash: TEth.Hex
            /** Defaults to auto: callTracer with event logs, then opcode logs only if the tracer is unsupported. Explicit modes never fall back. */
            tracer?: 'auto' | 'opcode' | 'callTracer'
        };

    /**
     * Decodes the original execution of a mined transaction on the source network.
     * Requires an endpoint configured with traceable: true, debug_traceTransaction,
     * and available historical state; never replays through traceCall. Execution
     * reverts are returned as failed call trees. Formatting defaults to full
     * addresses without color; getABI overrides lookup on client.network.
     * Auto prefers callTracer with logs and retries using opcode logs only for an
     * explicit unsupported-tracer error. Explicit tracer modes never fall back.
     * Native logs reflect provider output (reverted logs may be omitted); without
     * log positions, events are rendered after that frame's subcalls.
     */
    export async function loadTransaction(client: Web3Client, params: TLoadTransactionParams): Promise<TTraceResult> {
        const tx = await client.getTransaction(params.hash);
        if (tx == null) {
            throw new Error(`Transaction ${params.hash} was not found`);
        }
        if (tx.blockNumber == null) {
            throw new Error(`Transaction ${params.hash} is pending; a mined transaction is required`);
        }
        let traces: TClientDebugTraces;
        let callTrace: TClientCallTrace;
        let tracer = params.tracer ?? 'auto';
        try {
            if (tracer !== 'opcode') {
                try {
                    callTrace = await client.debug.getTransactionTrace(params.hash, { withLog: true });
                } catch (error) {
                    if (tracer !== 'auto' || !isUnsupportedCallTracer(error)) {
                        throw error;
                    }
                    tracer = 'opcode';
                }
            }
            if (tracer === 'opcode') {
                traces = await client.debug.getTransactionOpcodeTrace(params.hash);
            }
        } catch (error) {
            const message = error?.message ?? String(error);
            if (error?.code === -32601 || /method .*not (found|supported|available)|unsupported.*trac|tracing.*not supported/i.test(message)) {
                throw Object.assign(new Error(`Transaction tracing is unsupported (debug_traceTransaction): ${message}`), { cause: error });
            }
            if (/missing trie node|historical state|state .*unavailable|required historical state|state is not available|pruned/i.test(message)) {
                throw Object.assign(new Error(`Historical state is unavailable for transaction ${params.hash}: ${message}`), { cause: error });
            }
            throw error;
        }
        if (tracer !== 'opcode') {
            const frames = getCallTracerFrames(callTrace);
            return serialize({
                ...params,
                tx,
                traces: { failed: frames[0].failed, returnValue: frames[0].output },
                color: params.color ?? false,
                shortAddress: params.shortAddress ?? false,
                getABI: params.getABI ?? (address => $abiProvider.getAbi(address, client.network)),
            }, frames);
        }
        if (!Array.isArray(traces?.structLogs)) {
            throw new Error('debug_traceTransaction must return opcode structLogs, not callTracer output');
        }
        if (traces.structLogs.some(log => !Array.isArray(log.stack) || !Array.isArray(log.memory))) {
            throw new Error('debug_traceTransaction opcode logs must include stack and memory');
        }
        return load(client, {
            ...params,
            tx,
            traces: {
                ...traces,
                returnValue: traces.returnValue == null ? undefined : $hex.ensure(traces.returnValue),
            },
        });
    }

    function isUnsupportedCallTracer(error: { message?: string }): boolean {
        const message = error?.message ?? '';
        return /only supports the default tracer|(?:unknown|unsupported|unrecognized|not supported)\s+(?:built-in\s+)?tracer\s*[:=]?\s*["']?callTracer\b|\bcallTracer\b["']?\s+(?:tracer\s+)?(?:is\s+)?(?:not supported|unsupported|not available|not found)|(?:custom|named) tracers? (?:are |is )?not supported/i.test(message);
    }

    export async function load (
        client: Web3Client,
        params: Omit<TTraceParams, 'traces' | 'getABI'> & Partial<Pick<TTraceParams, 'traces' | 'getABI'>>
    ): Promise<TTraceResult> {
        let traces = params.traces ?? await client.debug.traceCall(params.tx);
        return serialize({
            ...params,
            traces,
            color: params.color ?? false,
            shortAddress: params.shortAddress ?? false,
            getABI: params.getABI ?? (address => $abiProvider.getAbi(address, client.network)),
        });
    }

    /** Returns the root call tree, with bigints converted to decimal strings for JSON. */
    export async function getCalls(params: TTraceParams): Promise<TCall> {
        return (await serialize(params)).call;
    }

    function createCall(frame: TTraceFrame, abi: TEth.Abi.Item | null): TCall {
        return {
            type: frame.callOp as TCall['type'],
            gasUsed: frame.gasUsed ?? null,
            to: frame.to,
            method: abi != null && 'name' in abi ? abi.name : frame.selector,
            args: getCallArgs(frame, abi),
            return: getCallReturn(frame, abi),
            abi,
            failed: frame.failed === true,
            ...(frame.error != null ? { error: frame.error } : {}),
            calls: [],
            input: frame.input,
        };
    }

    function getCallArgs(frame: TTraceFrame, abi: TEth.Abi.Item | null): Record<string, any> | null {
        if (abi == null || frame.input == null) {
            return null;
        }
        try {
            let inputs = 'inputs' in abi ? abi.inputs ?? [] : [];
            let values = $abiCoder.decode(inputs as any, `0x${frame.input.slice(10)}`);
            return Object.fromEntries(inputs.map((input, i) => [
                input.name?.trim() || `arg${i}`, toJsonValue(values[i])
            ]));
        } catch {
            return null;
        }
    }

    function getCallReturn(frame: TTraceFrame, abi: TEth.Abi.Item | null): any {
        if (frame.output == null) {
            return null;
        }
        try {
            if (frame.failed) {
                let error = $contract.decodeCustomError(frame.output, $contract.store.getFlattened());
                return error != null ? toJsonValue(error) : frame.output;
            }
            let outputs = abi != null && 'outputs' in abi ? abi.outputs ?? [] : [];
            if (outputs.length > 0) {
                let values = $abiCoder.decode(outputs as any, frame.output);
                return outputs.length === 1
                    ? toJsonValue(values[0])
                    : Object.fromEntries(outputs.map((output, i) => [
                        output.name?.trim() || `out${i}`, toJsonValue(values[i])
                    ]));
            }
        } catch {
            // Retain full bytes when output or revert data cannot be decoded.
        }
        return frame.output;
    }

    function toJsonValue(value: any): any {
        if (typeof value === 'bigint') {
            return value.toString();
        }
        if (Array.isArray(value)) {
            return value.map(toJsonValue);
        }
        if (value != null && typeof value === 'object') {
            return Object.fromEntries(Object.entries(value).map(([key, val]) => [key, toJsonValue(val)]));
        }
        return value;
    }

    function getFrames(params: TTraceParams): TTraceFrame[] {
        const logs = params.traces.structLogs ?? [];
        const frames = buildFrames(logs.length > 0 ? logs : [{ depth: 0, op: 'STOP' } as TStructLog]);
        const root = frames[0];
        root.callOp = params.tx.to != null ? 'CALL' : 'CREATE';
        root.to = params.tx.to ?? null;
        root.value = params.tx.value ?? null;
        root.input = getInput(params.tx);
        root.selector = getSelector(params.tx);
        root.output = params.traces.returnValue ?? root.output;
        root.failed = params.traces.failed;
        if (params.traces.gas != null) {
            root.gasUsed = BigInt(params.traces.gas).toString();
        } else if (root.callOp === 'CREATE') {
            root.gasUsed = null;
        }
        return frames;
    }

    export async function format (params: TTraceParams): Promise<string> {
        return (await serialize(params)).formatted;
    }

    /** Builds both representations from the same frames and ABI cache. */
    async function serialize(params: TTraceParams, frames = getFrames(params)): Promise<TTraceResult> {
        const abiCache = new Map<string, Promise<TAbiMeta | null>>();

        const entryAbiMeta = params.tx.to != null
            ? await getAbiMeta(params.tx.to)
            : null;
        const entryAbiItem = getFunctionAbiItem(entryAbiMeta, getSelector(params.tx));

        const calls = await Promise.all(frames.map(async frame => {
            let abiMeta = frame.to != null && frame.callOp !== 'CREATE' && frame.callOp !== 'CREATE2'
                ? await getAbiMeta(frame.to)
                : null;
            let abiItem = getFunctionAbiItem(abiMeta, frame.selector);

            if (frame.id !== 0) {
                frame.label = formatFrameLabel(frame, abiMeta?.contractName ?? abiMeta?.name, abiItem, params);
            }
            for (let event of frame.events) {
                event.label = formatEventLabel(event, abiMeta, params);
                let context = frame;
                while (context.parentId != null && ['DELEGATECALL', 'CALLCODE'].includes(context.callOp)) {
                    context = frames[context.parentId];
                }
                event.call = createEvent(event, abiMeta, event.address ?? context.to);
            }
            return createCall(frame, abiItem);
        }));

        for (let frame of frames) {
            calls[frame.id].calls = [
                ...frame.children.map(child => ({ index: child.start, call: calls[child.id] })),
                ...frame.events.map(event => ({ index: event.index, call: event.call })),
            ].sort((a, b) => a.index - b.index).map(entry => entry.call);
            if (frame.id !== 0) {
                frame.label ??= formatFrameLabel(frame, null, null, params);
            }
            for (let event of frame.events) {
                event.label ??= formatEventLabel(event, null, params);
            }
        }

        let lines: string[] = [];
        let entryLine = formatEntrypointLabel(params.tx, params.traces, entryAbiMeta?.contractName ?? entryAbiMeta?.name, entryAbiItem, params);
        lines.push(`${entryLine}${params.traces.failed ? color('red', ' [FAILED]', params) : ''}`);

        let root = frames[0];
        if (root != null) {
            appendEntries(root, 1, lines);
        }

        let addresses = alot
            .fromObject(params.addresses ?? {})
            .sortByLocalCompare(x => x.value, 'asc')
            .map(x => {
                return `${x.key} <=> ${x.value}`;
            })
            .toArray();

        lines.push('\n', ...addresses);

        return { call: calls[0], formatted: lines.join('\n') };

        async function getAbiMeta(contract: TEth.Address): Promise<TAbiMeta | null> {
            let key = contract.toLowerCase();
            if (abiCache.has(key) === false) {
                abiCache.set(key, Promise.resolve().then(() => params.getABI(contract)).catch(() => null));
            }
            return await abiCache.get(key);
        }

        function appendEntries(frame: TTraceFrame, level: number, out: string[]) {
            let indent = '  '.repeat(level);
            let entries = [
                ...frame.children.map(child => ({ kind: 'frame' as const, index: child.start, frame: child })),
                ...frame.events.map(event => ({ kind: 'event' as const, index: event.index, event })),
            ].sort((a, b) => a.index - b.index);

            for (let entry of entries) {
                if (entry.kind === 'frame') {
                    out.push(`${indent}${entry.frame.label}${entry.frame.failed ? color('red', ' [FAILED]', params) : ''}`);
                    appendEntries(entry.frame, level + 1, out);
                    continue;
                }
                out.push(`${indent}${entry.event.label}`);
            }
        }
    }

    /** Adapts native call frames; ABI decoding and rendering remain shared. */
    function getCallTracerFrames(trace: TClientCallTrace): TTraceFrame[] {
        const frames: TTraceFrame[] = [];
        visit(trace, null, 0);
        return frames;

        function visit(call: TClientCallTrace, parent: TTraceFrame | null, depth: number): TTraceFrame {
            if (call == null || !['CALL', 'STATICCALL', 'DELEGATECALL', 'CALLCODE', 'CREATE', 'CREATE2', 'SELFDESTRUCT'].includes(call.type)
                || (call.calls != null && !Array.isArray(call.calls))
                || (call.logs != null && !Array.isArray(call.logs))) {
                throw new Error('debug_traceTransaction must return native callTracer frames');
            }
            const input = call.input == null ? null : $hex.ensure(call.input);
            const frame: TTraceFrame = {
                id: frames.length,
                parentId: parent?.id ?? null,
                depth,
                start: frames.length,
                end: frames.length,
                callSite: null,
                callOp: call.type,
                to: call.to ?? null,
                value: call.value == null ? null : BigInt(call.value),
                input,
                selector: input != null && input.length >= 10 && call.type !== 'CREATE' && call.type !== 'CREATE2'
                    ? input.slice(0, 10) as TEth.Hex : null,
                output: call.output == null ? null : $hex.ensure(call.output),
                gasUsed: call.gasUsed == null ? null : BigInt(call.gasUsed).toString(),
                failed: call.error != null,
                error: call.error,
                children: [],
                events: [],
            };
            frames.push(frame);
            frame.children = (call.calls ?? []).map((child, index) => {
                const childFrame = visit(child, frame, depth + 1);
                childFrame.start = index * 2 + 1;
                return childFrame;
            });
            frame.events = (call.logs ?? []).map(log => ({
                address: log.address,
                // Native positions count preceding subcalls; preserve event array order at ties.
                // Older providers omit positions, so place those events after the subcalls.
                index: Number(log.position ?? frame.children.length) * 2,
                op: `LOG${log.topics.length}`,
                topics: log.topics,
                data: log.data,
            }));
            frame.end = frames.length - 1;
            return frame;
        }
    }

    function buildFrames(logs: TStructLog[]): TTraceFrame[] {
        let root: TTraceFrame = {
            id: 0,
            parentId: null,
            depth: logs[0].depth,
            start: 0,
            end: logs.length - 1,
            callSite: null,
            callOp: 'ROOT',
            to: null,
            value: null,
            input: null,
            selector: null,
            output: null,
            children: [],
            events: []
        };

        let frames = [ root ];
        let open = [ root ];
        const firstEvent = getEventMeta(logs[0], 0);
        if (firstEvent != null) {
            root.events.push(firstEvent);
        }

        for (let i = 1; i < logs.length; i++) {
            let prev = logs[i - 1];
            let current = logs[i];

            while (open.length > 0 && open[open.length - 1].depth > current.depth) {
                let closing = open.pop();
                closing.end = i - 1;
            }

            let active = open[open.length - 1];
            if (current.depth > active.depth) {
                let meta = CALL_OPS.has(prev.op)
                    ? getCallMeta(prev)
                    : { op: prev.op, to: null, value: null, input: null, selector: null };

                let frame: TTraceFrame = {
                    id: frames.length,
                    parentId: active.id,
                    depth: current.depth,
                    start: i,
                    end: i,
                    callSite: i - 1,
                    callOp: meta.op,
                    to: meta.to,
                    value: meta.value,
                    input: meta.input,
                    selector: meta.selector,
                    output: null,
                    children: [],
                    events: []
                };
                active.children.push(frame);
                frames.push(frame);
                open.push(frame);
                active = frame;
            }

            let event = getEventMeta(current, i);
            if (event != null) {
                active.events.push(event);
            }

            active.end = i;
        }

        while (open.length > 0) {
            let frame = open.pop();
            frame.end = logs.length - 1;
        }

        for (let frame of frames) {
            let endLog = logs[frame.end];
            frame.exitOp = endLog?.op;
            frame.failed = FAILURE_OPS.has(frame.exitOp);
            frame.output = getOutputMeta(endLog);
            const startLog = logs[frame.start];
            // Gas remaining at entry/exit includes descendant consumption without summing
            // CALL gasCost, which can include forwarded gas that the callee returns unused.
            if (startLog.gas != null && endLog?.depth === frame.depth
                && frame.callOp !== 'CREATE' && frame.callOp !== 'CREATE2') {
                if (endLog.error || endLog.op === 'INVALID') {
                    frame.gasUsed = BigInt(startLog.gas).toString();
                } else if (['STOP', 'RETURN', 'REVERT', 'SELFDESTRUCT'].includes(endLog.op)
                    && endLog.gas != null && endLog.gasCost != null) {
                    const used = BigInt(startLog.gas) - BigInt(endLog.gas) + BigInt(endLog.gasCost);
                    if (used >= 0n && used <= BigInt(startLog.gas)) {
                        frame.gasUsed = used.toString();
                    }
                }
            }
        }

        return frames;
    }

    function getCallMeta(log: TStructLog): {
        op: string
        to: TEth.Address | null
        value: bigint | null
        input: TEth.Hex | null
        selector: TEth.Hex | null
    } {
        let stack = log.stack ?? [];
        let to: TEth.Address | null = null;
        let value: bigint | null = null;
        let inputOffset = 0;
        let inputSize = 0;

        if (log.op === 'CALL' || log.op === 'CALLCODE') {
            if (stack.length < 7) {
                return { op: log.op, to: null, value: null, input: null, selector: null };
            }
            to = toAddress(stack[stack.length - 2]);
            value = toBigInt(stack[stack.length - 3]);
            inputOffset = toNumber(stack[stack.length - 4]);
            inputSize = toNumber(stack[stack.length - 5]);
        } else if (log.op === 'STATICCALL' || log.op === 'DELEGATECALL') {
            if (stack.length < 6) {
                return { op: log.op, to: null, value: null, input: null, selector: null };
            }
            to = toAddress(stack[stack.length - 2]);
            inputOffset = toNumber(stack[stack.length - 3]);
            inputSize = toNumber(stack[stack.length - 4]);
        } else {
            return { op: log.op, to: null, value: null, input: null, selector: null };
        }

        let input = readMemory(log.memory ?? [], inputOffset, inputSize);
        let selector = input != null && input.length >= 10
            ? input.slice(0, 10) as TEth.Hex
            : null;

        return {
            op: log.op,
            to,
            value,
            input,
            selector,
        };
    }

    function getEventMeta(log: TStructLog, index: number): TTraceEvent | null {
        let match = /^LOG([0-4])$/.exec(log.op);
        if (match == null) {
            return null;
        }
        let topicCount = Number(match[1]);
        let stack = log.stack ?? [];
        if (stack.length < topicCount + 2) {
            return null;
        }
        let offset = toNumber(stack[stack.length - 1]);
        let size = toNumber(stack[stack.length - 2]);
        let topics = Array.from({ length: topicCount }, (_, i) => {
            return $hex.ensure(stack[stack.length - 3 - i]) as TEth.Hex;
        });
        let data = readMemory(log.memory ?? [], offset, size) ?? '0x';
        return {
            index,
            op: log.op,
            topics,
            data,
        };
    }

    function readMemory(memory: string[], offset: number, size: number): TEth.Hex | null {
        if (size <= 0 || memory.length === 0) {
            return null;
        }
        let hex = memory.join('');
        let start = offset * 2;
        let end = start + size * 2;
        // Struct logs capture memory before the opcode expands it with zero bytes.
        return `0x${hex.slice(start, end).padEnd(size * 2, '0')}` as TEth.Hex;
    }

    function formatEntrypointLabel(
        tx: TEth.TxLike,
        traces: TClientDebugTraces,
        contractName: string | null,
        abi: TEth.Abi.Item | null,
        params: {
            color?: boolean
        }
    ): string {
        let frame: TTraceFrame = {
            id: -1,
            parentId: null,
            depth: 0,
            start: 0,
            end: 0,
            callSite: null,
            callOp: '',
            to: tx.to ?? null,
            value: tx.value ?? null,
            input: getInput(tx),
            selector: getSelector(tx),
            output: traces.returnValue ?? null,
            children: [],
            events: [],
            failed: traces.failed,
            exitOp: null,
        };
        return formatFrameLabel(frame, contractName, abi, params);
    }

    function formatFrameLabel(frame: TTraceFrame, contractName: string | null, abi: TEth.Abi.Item | null, params: {
            shortAddress?: boolean
            color?: boolean
            addresses?: Record<string, string>
        }
    ): string {
        let head = color('gray', frame.callOp.toLowerCase(), params);
        let suffix = '';

        if (frame.to != null) {
            let address = shortAddress(frame.to, params);
            if (contractName != null && abi != null && 'name' in abi && abi.name != null) {
                let args = frame.input != null
                    ? decodeArgs(abi, frame.input, params)
                    : '';
                if (params != null) {
                    params.addresses ??= {};
                    params.addresses[address] = contractName;
                }
                suffix = `${color('bold', contractName, params)}.${color('magenta', abi.name, params)}(${args})`;
            } else {
                suffix = `${address}${frame.selector ? ` ${frame.selector}` : ''}`;
                if (frame.input != null) {
                    suffix += ` calldata=${shortHex(frame.input, 18, 10)}`;
                }
            }
        }

        if (frame.value != null && frame.value !== 0n) {
            suffix += `${suffix ? ' ' : ''}`;
            if (frame.value && BigInt(frame.value) > 0n) {
                suffix += `value=${frame.value.toString()}`
            }
        }
        if (frame.exitOp != null && frame.exitOp !== 'STOP' && frame.exitOp !== 'RETURN') {
            suffix += `${suffix ? ' ' : ''}exit=${frame.exitOp}`;
        }
        if (frame.output != null) {
            let returnValue = formatReturnValue(frame, abi, params);
            suffix += `: ${returnValue}`;
        }

        return suffix ? `${head} ${suffix}` : head;
    }

    function createEvent(event: TTraceEvent, meta: TAbiMeta | null, address: TEth.Address | null): TCall {
        let abi: TEth.Abi.Item = null;
        let args: Record<string, any> = null;
        const log = { address, topics: event.topics, data: event.data } as TEth.Log;
        try {
            abi = $abi.findAbiForLog(log, meta?.abi ?? []);
            if (abi == null) {
                const anonymous = (meta?.abi ?? []).filter(item => item.type === 'event' && item.anonymous === true);
                const candidates = anonymous.filter(item => {
                    try {
                        $abi.decodeLog(log, item);
                        return true;
                    } catch {
                        return false;
                    }
                });
                if (candidates.length === 1) {
                    abi = candidates[0];
                }
            }
            if (abi != null) {
                const decoded = $abi.decodeLog(log, abi);
                args = Object.fromEntries(decoded.arguments.map((arg, i) => [arg.name?.trim() || `arg${i}`, toJsonValue(arg.value)]));
            }
        } catch {
            // Unknown, ambiguous or malformed logs retain their raw payload.
        }
        return {
            type: 'EVENT', to: address, method: abi?.name ?? event.topics[0] ?? event.op,
            args, abi, topics: event.topics, data: event.data, input: event.data,
            gasUsed: null, return: null, failed: false, calls: [],
        };
    }

    function formatEventLabel(event: TTraceEvent, abiMeta: TAbiMeta | null | undefined, params: {
        color?: boolean
    }): string {
        let abi = getEventAbiItem(abiMeta, event.topics);
        if (abi == null) {
            let head = color('cyan', 'event', params);
            let name = event.topics[0] != null
                ? shortHex(event.topics[0], 18, 10)
                : event.op;
            return `${head} ${name}`;
        }

        let args = decodeEventArgs(abi, event, params);
        return `${color('cyan', 'event', params)} ${color('magenta', abi.name, params)}(${args})`;
    }

    function getFunctionAbiItem(abiMeta: TAbiMeta | null | undefined, selector: TEth.Hex | null): TEth.Abi.Item | null {
        if (abiMeta == null || selector == null) {
            return null;
        }
        return abiMeta.abi.find(item => {
            if (item.type !== 'function' || !('name' in item)) {
                return false;
            }
            return $abiUtils.getMethodSignature(item) === selector;
        }) ?? null;
    }

    function getEventAbiItem(abiMeta: TAbiMeta | null | undefined, topics: TEth.Hex[]): TEth.Abi.Item | null {
        if (abiMeta == null) {
            return null;
        }
        return abiMeta.abi.find(item => {
            if (item.type !== 'event' || !('name' in item) || item.name == null) {
                return false;
            }
            if ('anonymous' in item && item.anonymous === true) {
                return topics.length === (item.inputs?.filter(x => x.indexed).length ?? 0);
            }
            return topics[0] === $abiUtils.getTopicSignature(item);
        }) ?? null;
    }

    function decodeArgs(abi: TEth.Abi.Item, input: TEth.Hex, params: {
        color?: boolean
    }): string {
        try {
            let inputs = 'inputs' in abi && Array.isArray(abi.inputs)
                ? abi.inputs
                : [];
            if (inputs.length === 0) {
                return '';
            }
            let data = `0x${input.slice(10)}` as TEth.Hex;
            let values = $abiCoder.decode(inputs as any, data);
            return inputs.map((param, index) => {
                let name = param.name?.trim() || `arg${index}`;
                return `${name}: ${formatValue(values[index], params)}`;
            }).join(', ');
        } catch {
            return shortHex(input, 18, 10);
        }
    }

    function decodeEventArgs(abi: TEth.Abi.Item, event: TTraceEvent, params: {
        color?: boolean
    }): string {
        try {
            let inputs = 'inputs' in abi && Array.isArray(abi.inputs)
                ? abi.inputs
                : [];
            if (inputs.length === 0) {
                return '';
            }
            let dataInputs = inputs.filter(x => x.indexed !== true);
            let dataValues = dataInputs.length > 0
                ? $abiCoder.decode(dataInputs as any, event.data)
                : [];
            let topicIndex = 'anonymous' in abi && abi.anonymous === true ? 0 : 1;
            let dataIndex = 0;

            return inputs.map((param, index) => {
                let name = param.name?.trim() || `arg${index}`;
                let value;
                if (param.indexed === true) {
                    let topic = event.topics[topicIndex++];
                    if (topic == null) {
                        value = 'undefined';
                    } else if ($abiUtils.isDynamicType(param.type)) {
                        value = topic;
                    } else {
                        value = $abiCoder.decode([ param ] as any, topic)[0];
                    }
                } else {
                    value = dataValues[dataIndex++];
                }
                return `${name}: ${formatValue(value, params)}`;
            }).join(', ');
        } catch {
            let rendered = [
                ...event.topics.map(topic => shortHex(topic, 18, 10)),
                event.data !== '0x' ? shortHex(event.data, 18, 10) : null,
            ].filter(Boolean);
            return rendered.join(', ');
        }
    }

    function formatReturnValue(frame: TTraceFrame, abi: TEth.Abi.Item | null, params: {
        color?: boolean
    }): string {
        if (frame.output == null) {
            return '0x';
        }
        if (frame.failed !== true && abi != null) {
            try {
                let outputs = 'outputs' in abi && Array.isArray(abi.outputs)
                    ? abi.outputs
                    : [];
                if (outputs.length > 0) {
                    let values = $abiCoder.decode(outputs as any, frame.output);
                    return outputs.map((param, index) => {
                        let name = param.name?.trim();
                        if (!name && outputs.length > 1) {
                            name = `out${index}`;
                        }
                        if (name) {
                            name += ': ';
                        }
                        return `${name ?? ''}${formatValue(values[index], params)}`;
                    }).join(', ');
                }
            } catch {
                // Fall back to raw bytes if decoding fails
            }
        }
        if (frame.failed) {
            try {
                let abis = $contract.store.getFlattened();
                let error = $contract.decodeCustomError(frame.output, abis);
                if (error) {
                    return JSON.stringify(error, (_, value) => typeof value === 'bigint' ? value.toString() : value);
                }
            } catch {
                // Keep the trace readable even when revert data cannot be decoded.
            }
        }
        return shortHex(frame.output, 18, 10);
    }

    function getOutputMeta(log: TStructLog | null | undefined): TEth.Hex | null {
        if (log == null || (log.op !== 'RETURN' && log.op !== 'REVERT')) {
            return null;
        }
        let stack = log.stack ?? [];
        if (stack.length < 2) {
            return null;
        }
        let offset = toNumber(stack[stack.length - 1]);
        let size = toNumber(stack[stack.length - 2]);
        return readMemory(log.memory ?? [], offset, size);
    }

    function getInput(tx: TEth.TxLike): TEth.Hex | null {
        return tx.data ?? tx.input ?? null;
    }

    function getSelector(tx: TEth.TxLike): TEth.Hex | null {
        let input = getInput(tx);
        return input != null && input.length >= 10
            ? input.slice(0, 10) as TEth.Hex
            : null;
    }

    function formatValue(value: any, params: { color?: boolean }): string {
        if (typeof value === 'bigint') {
            return color('cyan', value.toString(), params);
        }
        if (Array.isArray(value)) {
            return `[${value.map(x => formatValue(x, params)).join(', ')}]`;
        }
        if (value != null && typeof value === 'object') {
            let entries = Object.entries(value);
            return `{ ${entries.map(([ key, val ]) => `${key}: ${formatValue(val, params)}`).join(', ')} }`;
        }
        if (typeof value === 'string') {
            if (/^0x[a-fA-F0-9]{40}$/.test(value)) {
                return value as TEth.Address;
            }
            if (/^0x[a-fA-F0-9]{18,}$/.test(value)) {
                return shortHex(value as TEth.Hex, 18, 10);
            }
            return color('yellow', value, params);
        }
        return String(value);
    }

    function shortAddress(address: TEth.Address, params: {
        shortAddress?: boolean
    }): string {
        if (params.shortAddress === false) {
            return address;
        }
        return `${address.slice(0, 8)}...${address.slice(-4)}`;
    }

    function shortHex(hex: TEth.Hex, start: number, end: number): string {
        if (hex.length <= start + end) {
            return hex;
        }
        return `${hex.slice(0, start)}...${hex.slice(-end)}`;
    }

    function toAddress(word: string): TEth.Address {
        let hex = word.replace(/^0x/, '').slice(-40).toLowerCase();
        return `0x${hex}` as TEth.Address;
    }

    function toBigInt(word: string): bigint {
        return $bigint.from($hex.ensure(word));
    }

    function toNumber(word: string): number {
        let value = toBigInt(word);
        return value > BigInt(Number.MAX_SAFE_INTEGER)
            ? Number.MAX_SAFE_INTEGER
            : Number(value);
    }

    function color (name: keyof (typeof ColorData['ColorAscii'])['value'], str: string, params: { color?: boolean }): string {
        if (!params.color) {
            return str;
        }
        return $color(`${name}<${str}>`);
    }
}
