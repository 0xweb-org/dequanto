import alot from 'alot';
import { keccak_256 } from '@noble/hashes/sha3';

import type { TAbiItem } from 'dequanto/types/TAbi';

import { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem';
import { TBufferLike } from 'dequanto/models/TBufferLike';

import { $abiUtils } from './$abiUtils';
import { $abiParser } from './$abiParser';
import { $require } from './$require';
import { $buffer } from './$buffer';
import { TEth } from 'dequanto/models/TEth';
import { $logger } from './$logger';

import { EvmBytecode } from 'dequanto/evm/EvmBytecode';
import { $bytecode } from 'dequanto/evm/utils/$bytecode';
import { $hex } from './$hex';
import { $is } from './$is';
import { $abi } from 'dequanto/abi/$abi';

export namespace $contract {

    export function keccak256(str: string | TBufferLike, output: 'buffer'): Uint8Array
    export function keccak256(str: string | TBufferLike, output?: 'hex'): TEth.Hex
    export function keccak256(str: string | TBufferLike, output?: 'buffer' | 'hex'): Uint8Array | TEth.Hex {
        if (str == null || str === '0x') {
            return `0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470`;
        }
        let input;
        if (typeof str === 'string') {
            input = $is.Hex(str)
                ? $buffer.fromHex(str)
                : $buffer.fromString(str);
        } else {
            input = str;
        }
        let hashBytes = keccak_256(input);
        if (output === 'buffer') {
            return hashBytes
        }
        return $buffer.toHex(hashBytes);
    }

    export function normalizeArgs(args: any[]) {
        return args.map(val => {
            if (val?._isBigNumber) {
                return BigInt(val.toString());
            }
            if (Array.isArray(val)) {
                return normalizeArgs(val);
            }
            return val;
        })
    }
    function normalizeValue(val: any) {
        if (val == null || typeof val !== 'object') {
            return val;
        }
        if (val?._isBigNumber) {
            return BigInt(val.toString());
        }
        return val;
    }

    export function extractLogsForAbi(tx: TEth.TxReceipt, abiItem: string | TAbiItem): ITxLogItem[] {
        let topicHash = $abiUtils.getMethodHash(abiItem);
        let logs = tx
            .logs
            .filter(log => {
                return log.topics[0] === topicHash;
            })
            .map(log => {
                return parseLogWithAbi(log, abiItem);
            })
        return logs;
    }

    export function parseInputData(inputHex: string, abis: TAbiItem[]) {
        return $abi.decodeCall(inputHex, abis);
    }

    export function decodeDeploymentArguments(input: TEth.Hex, ctorAbi: TAbiItem) {
        let { arguments: hex } = $bytecode.parseContractCreation(input);
        if ($hex.isEmpty(hex)) {
            return null;
        }
        let decoded = $abiUtils.decode(ctorAbi.inputs, hex);
        return {
            encoded: hex,
            ...decoded
        };
    }
    export function parseDeploymentBytecode(input: TEth.Hex) {

        let evm = new EvmBytecode(input, { withConstructorCode: true });
        let opcodes = evm.getOpcodes();
        let codeSize = opcodes.findIndex(x => x.name === 'CODESIZE');
        if (codeSize === -1) {
            return {
                bytecode: input,
                arguments: '0x',
            };
        }
        let prev = opcodes[codeSize - 1];
        $require.True(/PUSH/.test(prev.name), `PUSH expected but got ${prev.name}`);

        let codeSizeValue = $buffer.toBigInt(prev.pushData) * 2n;
        let inputCursor = 2 /*0x*/ + Number(codeSizeValue);
        return {
            bytecode: input.substring(0, inputCursor),
            arguments: '0x' + input.substring(inputCursor),
        };
    }

    export function decodeCustomError(errorDataHex: string | { type, params } | any, abiArr: TAbiItem[]) {
        if (errorDataHex == null) {
            return null;
        }
        if (typeof errorDataHex !== 'string') {
            let isUnknown = errorDataHex.type === 'Unknown' && typeof errorDataHex.params === 'string';
            if (isUnknown === false) {
                return errorDataHex;
            }
            errorDataHex = errorDataHex.params;
        }
        if (errorDataHex.startsWith('0x')) {
            let arr = abiArr?.length === 0 ? store.getFlattened() : abiArr;
            let errors = [
                ...(arr.filter(x => (x as any).type === 'error')),
                $abiParser.parseMethod(`Error(string)`),
                $abiParser.parseMethod(`Panic(uint256)`),
            ];
            let parsed = $contract.parseInputData(errorDataHex, errors);
            if (parsed) {
                return {
                    type: parsed.method,
                    params: parsed.params,
                }
            }
        }

        return {
            type: 'Unknown',
            params: errorDataHex
        };
    }

    export function parseLogWithAbi(log: TEth.Log, mix: TAbiItem[] | TAbiItem | string): ITxLogItem {
        return $abi.decodeLog(log, mix);
    }

    export function formatCall(call: { method?, type?, params?}) {
        let method = call.method ?? call.type ?? 'Unknown';
        let paramsStr = '';
        if (call.params != null) {
            if (typeof call.params === 'string') {
                paramsStr = call.params;
            } else {
                let arr = [];
                for (let key in call.params) {
                    let value = call.params[key];
                    if (value != null && typeof value === 'object') {
                        value = formatJson(value);
                    }
                    arr.push(`${key}=${value}`);
                }
                paramsStr = arr.join(', ');
            }
        }
        return `${method}(${paramsStr})`;
    }
    export function formatCallFromAbi(abi: TAbiItem, params: any[]) {
        let method = abi.name;
        let paramsItems = [];
        let count = Math.max(abi.inputs.length, params.length);
        for (let i = 0; i < count; i++) {
            let key = abi.inputs[i]?.name;
            let value = params[i];
            let valueStr = value != null && typeof value === 'object'
                ? formatJson(value)
                : String(value);

            if (key == null) {
                paramsItems.push(valueStr);
                continue;
            }
            paramsItems.push(`${key}=${valueStr}`);
        }
        let paramsStr = paramsItems.join(', ');
        return `${method}(${paramsStr})`;
    }

    export namespace store {
        interface IContractMeta {
            name?: string
            address?: TEth.Address
            abi: TAbiItem[]
        }
        let knownContracts = [] as IContractMeta[];
        let knownContractsAddresses = {} as Record<string, IContractMeta>

        // functionSelectorHash or eventTopicHash: AbiItem
        let knownAbiItems = {} as Record<string, (TEth.Abi.Item | string)[]>

        export function getFlattened() {
            return alot(knownContracts).mapMany(x => x.abi).toArray();
        }
        export function register(contract: {
            address?: TEth.Address
            name?: string
            abi: TAbiItem[]
        }) {
            if (contract.address != null) {
                const address = contract.address.toLowerCase() as TEth.Address;
                if (address in knownContractsAddresses) {
                    return;
                }
                knownContractsAddresses[address] = contract;
            }
            knownContracts.push(contract);

            contract.abi?.forEach(item => {
                registerAbiInner($abiUtils.getSignature(item), item);
            });
        }
        export function registerABIs(mix: Record<string, string | string[] | TEth.Abi.Item | TEth.Abi.Item[]> | TEth.Abi.Item[]) {
            if (Array.isArray(mix)) {
                mix.forEach(item => {
                    const sig = $abiUtils.getSignature(item);
                    registerAbiInner(sig, item);
                });
                return;
            }
            for (let sig in mix) {
                let x = mix[sig];
                if (Array.isArray(x)) {
                    let arr = x as (string | TEth.Abi.Item)[];
                    arr.forEach(abi => registerAbiInner(sig as TEth.Hex, abi));
                    continue;
                }
                let abi = x as (string | TEth.Abi.Item);
                registerAbiInner(sig as TEth.Hex, abi);
            }
        }
        function registerAbiInner (sig: TEth.Hex, item: TEth.Abi.Item | string) {
            const arr = (knownAbiItems[sig] ??= []);
            const has = arr.some(x => equalAbi(x, item));
            if (!has) {
                arr.push(item);
            }
        }
        export function has (address: TEth.Address) {
            return address.toLowerCase() in knownContractsAddresses;
        }

        export function getContract(address: TEth.Address) {
            return knownContracts.find(x => x.address === address);
        }

        export function getAbiItem(selector: TEth.Hex): TEth.Abi.Item[] {
            const arr = knownAbiItems[selector];
            if (arr == null) {
                return null;
            }
            let hasParsed = false;
            for (let i = 0; i < arr.length; i++) {
                let item = arr[i];
                if (typeof item === 'string') {
                    arr[i] = $abiUtils.parseAbi(item);
                    hasParsed = true;
                }
            }
            if (hasParsed) {
                for (let i = 0; i < arr.length; i++) {
                    let a = arr[i];
                    for (let j = i + 1; j < arr.length; j++) {
                        let b = arr[j];
                        if (equalAbi(a, b)) {
                            arr.splice(j, 1);
                            j--;
                        }
                    }
                }
            }
            return arr as TEth.Abi.Item[];
        }

        export function clear () {
            knownContracts = [];
            knownContractsAddresses = {};
            knownAbiItems = {};
        }
    }

    function equalAbi (a: string | TEth.Abi.Item, b: string | TEth.Abi.Item) {
        if (typeof a === 'string') {
            return a === b;
        }
        if (typeof b === 'string') {
            // new value is serialized
            return false;
        }
        // both are Items
        if (a.type !== b.type) {
            return false;
        }
        if (a.inputs?.length !== b.inputs?.length) {
            return false;
        }
        if (a.inputs?.length > 0 && !equalInputs(a.inputs, b.inputs)) {
            return false;
        }
        return true;
    }

    function equalInputs (a: TEth.Abi.Input[], b: TEth.Abi.Input[]) {
        if (a?.length !== b?.length) {
            return;
        }
        if (a?.length > 0) {
            for (let i = 0; i < a.length; i++) {
                let argA = a[i];
                let argB = b[i];
                if (argA.type !== argB.type) {
                    return false;
                }
                if (argA.indexed !== argB.indexed) {
                    return false;
                }
                if (argA.components != null && !equalInputs(argA.components, argB.components)) {
                    return false;
                }
            }
        }
        return true;
    }

    function formatJson(json) {
        let str = JSON.stringify(json, null, 2);
        str = str.replace(/"([\w]+)":/g, '$1:');
        return str;
    }
}
