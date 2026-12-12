import { UTest } from 'atma-utest';
import { strict as assert } from 'assert';
import { TEth } from 'dequanto/models/TEth';
import { $txData } from 'dequanto/utils/$txData';

UTest.create({
    'intent survives transaction preparation' () {
        const tx: TEth.Tx = { chainId: 1, nonce: 0, to: '0xabcdef', input: '0xabcd' };
        const hash = $txData.getTxIntentHash(tx);
        assert.match(hash, /^0x[0-9a-f]{64}$/);
        eq_(hash, $txData.getTxIntentHash({
            ...tx, nonce: 5, gas: 21_000n, maxFeePerGas: 10n,
        }));
        eq_(hash, $txData.getTxIntentHash({
            chainId: 1, to: '0xABCDEF', data: '0xABCD', value: 0n,
        }));
    },
    'intent fields affect identity' () {
        const tx = { chainId: 1 };
        const hash = $txData.getTxIntentHash(tx);
        for (const change of [
            { chainId: 2 }, { from: '0xab' as const },
            { to: '0x0000000000000000000000000000000000000000' as const },
            { value: 1n }, { input: '0x01' as const },
        ]) {
            notEq_(hash, $txData.getTxIntentHash({ ...tx, ...change }));
        }
        eq_(hash, $txData.getTxIntentHash({ ...tx, data: '0x', value: 0n }));
    },
    'rejects conflicting calldata aliases' () {
        assert.throws(() => $txData.getTxIntentHash({
            chainId: 1, input: '0xab', data: '0xcd',
        }), /input and data must match/);
        assert.doesNotThrow(() => $txData.getTxIntentHash({
            chainId: 1, input: '0xab', data: '0xAB',
        }));
    },
});
