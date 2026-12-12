import { TEth } from 'dequanto/models/TEth';
import { $bigint } from './$bigint';
import { $contract } from './$contract';

export namespace $txData {
    /**
     * Hashes the transaction intent, excluding nonce, gas fields and signature.
     * Includes the sender when supplied; identical intents produce the same ID.
     * https://eips.ethereum.org/EIPS/eip-712
     */
    export function getTxIntentHash(tx: Pick<TEth.Tx, 'chainId' | 'from' | 'to' | 'value' | 'input' | 'data'>): TEth.Hex {
        if (tx.input != null && tx.data != null && tx.input.toLowerCase() !== tx.data.toLowerCase()) {
            throw new Error('Transaction input and data must match');
        }
        const payload = JSON.stringify([
            'dequanto:tx-intent:v1',
            BigInt(tx.chainId ?? 1).toString(),
            tx.from?.toLowerCase() ?? null,
            tx.to?.toLowerCase() ?? null,
            (tx.value ?? 0n).toString(),
            (tx.input ?? tx.data ?? '0x').toLowerCase(),
        ]);
        return $contract.keccak256(payload);
    }

    export function getJson(txData: TEth.TxLike, defaults?: { defaultTxType?: number, chainId?: number}): TEth.TxLike {
        let json = <TEth.TxLike> {
            ...txData,
            type: txData.type ?? defaults?.defaultTxType,
            chainId: txData.chainId ?? defaults?.chainId
        };
        if (json.type === 1) {
            // delete `type` field in case old tx type. Some old nodes may reject type field presence
            delete json.type;
        }
        for (let key in json) {
            let value = json[key];
            if (typeof value === 'bigint') {
                json[key] = $bigint.toHex(value);
            }
        }
        return json;
    }
}
