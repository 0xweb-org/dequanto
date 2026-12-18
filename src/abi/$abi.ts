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
import { $logger } from 'dequanto/utils/$logger';
import { $require } from 'dequanto/utils/$require';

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

    export function decodeLog(log: TEth.Log, mix: TAbiItem[] | TAbiItem | string): ITxLogItem {
        let abiItem: TAbiItem;
        if (typeof mix === 'string') {
            abiItem = $abiParser.parseMethod(mix);
        } else if (Array.isArray(mix)) {
            abiItem = findAbiBySelector(log.topics[0], mix);
            if (abiItem == null) {
                $logger.log(`Abi not found for ${log.topics[0]} within ${mix.map(x => x.name)}`);
                return <any>{
                    event: 'Unknown',
                    ...log,
                }
            }
        } else {
            abiItem = mix;
        }

        let inputs = abiItem.inputs;
        if (log.topics.length === 1) {
            // Only the event signature is present: all arguments are encoded in data.
            inputs = inputs.map(input => ({ ...input, indexed: false }));
        } else if (inputs.every(input => input.indexed == null)) {
            // Without indexed metadata, retain the legacy assumption that topics
            // correspond to the leading arguments. Non-leading topics need an explicit ABI.
            let indexedCount = log.topics.length - 1;
            $require.True(indexedCount <= inputs.length, 'More event topics than ABI inputs');
            inputs = inputs.map((input, i) => ({ ...input, indexed: i < indexedCount }));
        }
        let dataInputs = inputs.filter(input => input.indexed !== true);
        let values = dataInputs.length > 0 ? $abiCoder.decode(dataInputs, log.data) : [];
        let topicIndex = 1;
        let dataIndex = 0;
        let args = inputs.map(input => {
            let value;
            if (input.indexed === true) {
                let bytes = log.topics[topicIndex++];
                // Indexed reference types contain hashes, including static arrays and tuples.
                let isHash = input.type === 'string' || input.type === 'bytes'
                    || input.type.includes('[') || input.type.startsWith('tuple');
                value = isHash ? bytes : $abiCoder.decode([input], bytes)[0];
            } else {
                value = values[dataIndex++];
            }
            return { name: input.name, value };
        });
        let params = args.reduce((agr, arg) => {
            agr[arg.name] = arg.value;
            return agr;
        }, {});

        return {
            id: log.blockNumber * 100_000 + log.logIndex,
            blockNumber: log.blockNumber,
            logIndex: log.logIndex,
            transactionHash: log.transactionHash,
            address: log.address,
            event: abiItem.name,
            arguments: args,
            params: params,
        };
    }

    function ensureTypes(types: TAbiType | TAbiType[]): TAbiType[] {
        let arr = Array.isArray(types) ? types : [types];
        return arr.map($abiCoder.normalizeType);
    }
}
