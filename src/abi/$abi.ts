import { TAbiInput, TAbiItem, TAbiOutput } from 'dequanto/types/TAbi';
import { ErrorFragment, EventFragment, FunctionFragment, ParamType } from './fragments';
import { TEth } from 'dequanto/models/TEth';
import { $abiCoder } from './$abiCoder';
import { $abiUtils } from 'dequanto/utils/$abiUtils';
import { $abiParser } from 'dequanto/utils/$abiParser';
import { $hex } from 'dequanto/utils/$hex';
import alot from 'alot';
import { $types } from 'dequanto/solidity/utils/$types';
import { $is } from 'dequanto/utils/$is';
import { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem';
import { $require } from 'dequanto/utils/$require';
import { AbiCoder } from './abi-coder';

export namespace $abi {
    type TAbiType = string | ParamType | TAbiInput;
    type TDecodeOptions = {
        loose?: boolean
        dynamic?: boolean
    };

    export function encode(types: TAbiType, values: any): TEth.Hex
    export function encode(types: TAbiType[], values: any[]): TEth.Hex
    export function encode(types: TAbiType | TAbiType[], values: any | any[]): TEth.Hex {
        const isSingle = Array.isArray(types) === false;
        const arr = ensureTypes(types);
        const hex = $abiCoder.encode(arr, isSingle ? [values] : values);
        return hex;
    }

    export function decode(types: TAbiType, hex: string, opts?: TDecodeOptions): any
    export function decode(types: TAbiType[], hex: string, opts?: TDecodeOptions): any[]
    export function decode(types: TAbiType | TAbiType[], hex: string, opts?: TDecodeOptions): any {
        const isSingle = Array.isArray(types) === false;
        const arr = ensureTypes(types);
        let result = $abiCoder.decode(arr, hex, opts);

        return isSingle ? result[0] : result;
    }

    export function encodeCall(abi: string | TAbiItem, params?: any[]): TEth.Hex {
        return $abiUtils.serializeMethodCallData(abi, params);
    }

    /**
     * Decodes call arguments using the first matching ABI.
     * Returns args as a { name, value }[] array in ABI input order.
     * Returns named params when all inputs have names, otherwise positional params.
     */
    export function decodeCall(inputHex: string, abis: TAbiItem[]) {
        if (abis == null || abis.length === 0 || inputHex == null) {
            return null;
        }
        let str = inputHex.substring(2);
        if (str === '') {
            return null;
        }
        let methodHex = `0x${str.substring(0, 8)}`;
        let bytesHex = `0x${str.substring(8)}`;

        let abi = abis.find(abi => {
            let sig = $abiUtils.getMethodSignature(abi);
            return sig === methodHex;
        });
        if (abi == null) {
            return null;
        }
        let params: any = $abiCoder.decode(abi.inputs, bytesHex);
        let args = alot(abi.inputs).map((x, i) => {
            return { name: x.name, value: params[i] }
        }).toArray();

        let asObject = abi.inputs.every(x => x.name != null);
        if (asObject) {
            params = alot(abi.inputs).map((x, i) => {
                return { key: x.name, value: params[i] }
            }).toDictionary(x => x.key, x => x.value);
        }
        return {
            method: abi.name,
            params,
            args,
        };
    }

    /** Returns the lowercase four-byte selector, or null for invalid or shorter calldata. */
    export function getSelectorFromData(data: string): TEth.Hex | null {
        if (typeof data !== 'string' || /^0x[\da-f]{8}(?:[\da-f]{2})*$/i.test(data) === false) {
            return null;
        }
        return data.substring(0, 10).toLowerCase() as TEth.Hex;
    }

    /** Computes the four-byte selector for a function or error, or the full topic hash for an event, from an ABI item or human-readable declaration. */
    export function getSelectorFromAbi(abi: string | TAbiItem): TEth.Hex {
        if (typeof abi === 'string') {
            abi = $abiUtils.parseAbi(abi);
        }
        if (abi.type === 'event') {
            return EventFragment.from(abi).topicHash as TEth.Hex;
        }
        if (abi.type === 'error') {
            return ErrorFragment.from(abi).selector as TEth.Hex;
        }
        return FunctionFragment.from(abi).selector as TEth.Hex;
    }

    /** Returns the first matching function or error ABI, or null. Does not validate encoded arguments. */
    export function findAbiByData(data: string, abi: TAbiItem[]): TAbiItem | null {
        return findAbiBySelector(getSelectorFromData(data), abi);
    }

    /** Returns the first matching function/error ABI for a four-byte selector or event ABI for a 32-byte topic hash, or null for invalid or unknown input. */
    export function findAbiBySelector(selector: string, abi: TAbiItem[]): TAbiItem | null {
        if (!$is.Hex(selector)) {
            return null;
        }
        selector = selector.toLowerCase();
        const isTopic = selector.length === 66;
        const isFn = selector.length === 10;
        if (!isTopic && !isFn) {
            return null;
        }
        return abi.find(item => {
            const matchesType = isTopic
                ? item.type === 'event'
                : item.type === 'function' || item.type === 'error';
            return matchesType && getSelectorFromAbi(item) === selector;
        }) ?? null;
    }

    export function decodeReturn<T = any>(abi: string | TAbiItem | TAbiOutput[], hex: string): T {
        let outputs = typeof abi === 'string'
            ? ($abiParser.parseMethod(abi).outputs ?? [])
            : (Array.isArray(abi) ? abi : abi.outputs ?? []);
        try {
            return decodeReturnInner(outputs, hex);
        } catch (error) {
            if (outputs.length > 1) {
                // Zero-pad missing trailing outputs only when all outputs are static
                // and the data ends at an output boundary.
                // Supports newer ABIs with trailing outputs that an older deployed contract does not return.
                const receivedWords = $hex.getBytesLength(hex) / 32;
                const abiWords = alot(outputs).sum($types.wordSizeOf);
                if (Number.isFinite(abiWords)
                    && Number.isInteger(receivedWords)
                    && receivedWords > 0
                    && receivedWords < abiWords
                ) {
                    let missingWords = abiWords - receivedWords;
                    let boundaryWords = missingWords;
                    for (let i = outputs.length - 1; i > -1; i--) {
                        boundaryWords -= $types.wordSizeOf(outputs[i]);
                        if (boundaryWords <= 0) {
                            break;
                        }
                    }
                    if (boundaryWords == 0) {
                        let expanded = hex + '0'.repeat(64 * missingWords);
                        return decodeReturnInner(outputs, expanded);
                    }
                }
            }
            throw error;
        }
    }

    function decodeReturnInner<T = any>(outputs: TAbiOutput[], hex: string): T {
        let returnAbi = outputs;
        let isDynamic: boolean = null;
        if (outputs.length > 1) {
            let isNamedTuple = outputs.every(x => x.name != null && x.name !== '');
            if (isNamedTuple) {
                returnAbi = [{ type: 'tuple', components: outputs, name: null }];
                isDynamic = false;
            }
        }

        try {
            let arr = $abiCoder.decode(returnAbi as any, hex, {
                dynamic: isDynamic
            });
            return returnAbi.length === 1 ? arr[0] : arr;
        } catch (error) {
            if (outputs.length === 1 && returnAbi.length === 1) {
                return $abiCoder.decodeSingle(returnAbi[0], hex);
            }
            throw error;
        }
    }

    /**
     * Selects a non-anonymous event by signature and decodability. Exact declared
     * layouts take precedence over trailing-indexed and legacy metadata fallbacks.
     * Returns null for unknown signatures; throws for invalid logs or ambiguous
     * distinct layouts. Equivalent layouts with different names are duplicates.
     * Anonymous events must be passed directly to decodeLog.
     */
    export function findAbiForLog(log: TEth.Log, abis: TAbiItem[]): TAbiItem | null {
        const topic = log.topics[0]?.toLowerCase();
        const candidates = abis.filter(abi => abi.type === 'event'
            && !abi.anonymous
            && getSelectorFromAbi(abi) === topic
        );
        if (candidates.length === 0) {
            return null;
        }
        const count = log.topics.length - 1;
        const exact: TAbiItem[] = [];
        const fallback: TAbiItem[] = [];
        for (const abi of candidates) {
            const inputs = abi.inputs ?? [];
            const declared = inputs.filter(input => input.indexed === true).length;
            if (declared === count) {
                exact.push(abi);
            } else {
                fallback.push(abi);
            }
        }
        // Filter exact layouts by count; let getLogInputs validate all fallback candidates.
        for (const { tolerant, matches } of [
            { tolerant: false, matches: exact },
            { tolerant: true, matches: fallback },
        ]) {
            const valid = new Map<string, TAbiItem>();
            for (const abi of matches) {
                try {
                    const inputs = getLogInputs(log, abi, tolerant);
                    decodeLogArguments(log, abi, inputs);
                    const layout = inputs.map(input => input.indexed ? '1' : '0').join('');
                    if (!valid.has(layout)) {
                        valid.set(layout, abi);
                    }
                } catch {
                    // This candidate cannot decode the complete log in this pass.
                }
            }
            if (valid.size > 1) {
                throw new Error(`Ambiguous event ABI layouts for ${log.topics[0]}`);
            }
            if (valid.size === 1) {
                return valid.values().next().value;
            }
        }
        throw new Error(`No event ABI layout can decode log ${log.topics[0]}`);
    }

    /**
     * Decodes the declared layout first. If argument topics are missing, only the
     * last indexed arguments may move to data; retained topics keep their order.
     * ABIs without any indexed metadata retain legacy leading-topic inference.
     * Each returned argument exposes its effective indexed flag; the ABI is unchanged.
     * Payloads must be complete canonical ABI encodings. Indexed references remain hashes.
     */
    export function decodeLog(log: TEth.Log, mix: TAbiItem[] | TAbiItem | string): ITxLogItem {
        const metadata = {
            id: log.blockNumber * 100_000 + log.logIndex,
            blockNumber: log.blockNumber,
            logIndex: log.logIndex,
            transactionHash: log.transactionHash,
            address: log.address,
        };
        let abiItem: TAbiItem;
        mix ??= [];
        if (typeof mix === 'string') {
            abiItem = $abiParser.parseMethod(mix);
            abiItem.anonymous = /\banonymous\s*$/.test(mix);
        } else if (Array.isArray(mix)) {
            abiItem = findAbiForLog(log, mix);
            if (abiItem == null) {
                return {
                    ...metadata,
                    event: '<unknown>',
                    topic0: log.topics[0],
                    arguments: null,
                    params: null,
                    log,
                };
            }
        } else {
            abiItem = mix;
        }

        let args: ITxLogItem['arguments'];
        try {
            args = decodeLogArguments(log, abiItem, getLogInputs(log, abiItem, false));
        } catch {
            args = decodeLogArguments(log, abiItem, getLogInputs(log, abiItem, true));
        }
        let params = args.reduce((agr, arg) => {
            agr[arg.name] = arg.value;
            return agr;
        }, {});

        return {
            ...metadata,
            event: abiItem.name,
            arguments: args,
            params: params,
        };
    }

    function getLogInputs(log: TEth.Log, abi: TAbiItem, tolerant: boolean): TAbiInput[] {
        const inputs = abi.inputs ?? [];
        const count = log.topics.length - (abi.anonymous ? 0 : 1);
        const declared = inputs.filter(input => input.indexed === true).length;
        $require.True(count >= 0, 'Missing event signature topic');
        if (count === declared) {
            return inputs;
        }
        $require.True(tolerant, 'Event topic count does not match declared indexed layout');
        if (inputs.every(input => input.indexed == null)) {
            $require.True(count <= inputs.length, 'More event topics than ABI inputs');
            return inputs.map((input, i) => ({ ...input, indexed: i < count }));
        }
        $require.True(count < declared, 'More event topics than indexed ABI inputs');
        let index = 0;
        return inputs.map(input => ({
            ...input,
            indexed: input.indexed === true && index++ < count,
        }));
    }

    function decodeLogArguments(log: TEth.Log, abi: TAbiItem, inputs: TAbiInput[]): ITxLogItem['arguments'] {
        $require.True(log.topics.every(topic => /^0x[\da-f]{64}$/i.test(topic)), 'Invalid event topic');
        const dataInputs = inputs.filter(input => input.indexed !== true);
        const values = decodeLogValues(dataInputs, log.data);
        let topicIndex = abi.anonymous ? 0 : 1;
        let dataIndex = 0;
        return inputs.map(input => {
            let value;
            const indexed = input.indexed === true;
            if (indexed) {
                const bytes = log.topics[topicIndex++];
                const isHash = input.type === 'string' || input.type === 'bytes'
                    || input.type.includes('[') || input.type.startsWith('tuple');
                value = isHash ? bytes : decodeLogValues([input], bytes)[0];
            } else {
                value = values[dataIndex++];
            }
            return { name: input.name, value, indexed };
        });
    }

    function decodeLogValues(inputs: TAbiInput[], bytes: string): any[] {
        $require.True(typeof bytes === 'string' && /^0x(?:[\da-f]{64})*$/i.test(bytes), 'Invalid event ABI data');
        // Validate raw positional values before tuple unwrapping, including unnamed
        // components. Round-tripping rejects ignored bytes, bad padding and offsets.
        const coder = AbiCoder.defaultAbiCoder();
        const values = coder.decode(inputs, bytes);
        inputs.forEach((input, i) => validateLogValue(ParamType.from(input), values[i]));
        $require.True(coder.encode(inputs, values).toLowerCase() === bytes.toLowerCase(), 'Non-canonical event ABI data');
        return $abiCoder.decode(inputs, bytes);
    }

    function validateLogValue(type: ParamType, value: any): void {
        if (value instanceof Error) {
            throw value;
        }
        if (type.isArray()) {
            value.forEach(item => validateLogValue(type.arrayChildren, item));
        } else if (type.isTuple()) {
            type.components.forEach((component, i) => validateLogValue(component, value[i]));
        } else if (type.type === 'address') {
            // AddressCoder accepts oversized words; round-tripping alone cannot reject them.
            $require.True(/^0x[\da-f]{40}$/i.test(value), 'Invalid event address');
        }
    }

    function ensureTypes(types: TAbiType | TAbiType[]): TAbiType[] {
        let arr = Array.isArray(types) ? types : [types];
        return arr.map($abiCoder.normalizeType);
    }
}
