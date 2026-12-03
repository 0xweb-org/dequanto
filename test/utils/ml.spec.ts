import { UTest } from 'atma-utest';
import { strict as assert } from 'assert';
import { $ml, TMlKemAlgorithm, TMlDsaAlgorithm } from 'dequanto/utils/$ml';
import { $crypto } from 'dequanto/utils/$crypto';
import { $buffer } from 'dequanto/utils/$buffer';

const native = require('crypto');

UTest.create({
    $config: { timeout: 30_000 },

    async 'defaults and authenticated encryption with the established key' () {
        const keys = await $ml.kem.generateKeyPair();
        eq_(keys.publicKey.algorithm.name, 'ML-KEM-768');
        eq_(keys.privateKey.extractable, false);
        eq_(keys.publicKey.extractable, true);
        await assert.rejects($ml.exportKey(keys.privateKey), /not extractable/);
        const { ciphertext, sharedKey } = await $ml.kem.encapsulate(keys.publicKey);
        eq_(sharedKey.length, 32);
        eq_(ciphertext.length, 1_088);
        const recipientKey = await $ml.kem.decapsulate(ciphertext, keys.privateKey);
        eq_($buffer.toHex(recipientKey), $buffer.toHex(sharedKey));
        const encrypted = await $crypto.encrypt('confidential payload', { secret: sharedKey });
        eq_(await $crypto.decrypt(encrypted, { secret: recipientKey, encoding: 'utf8' }), 'confidential payload');

        const changed = new Uint8Array(ciphertext);
        changed[0] ^= 1;
        const rejectedKey = await $ml.kem.decapsulate(changed, keys.privateKey);
        notEq_($buffer.toHex(rejectedKey), $buffer.toHex(sharedKey));
        await assert.rejects($crypto.decrypt(encrypted, { secret: rejectedKey }));
        await assert.rejects($ml.kem.decapsulate(ciphertext.slice(1), keys.privateKey));
        const otherKeys = await $ml.kem.generateKeyPair();
        const wrongKey = await $ml.kem.decapsulate(ciphertext, otherKeys.privateKey);
        notEq_($buffer.toHex(wrongKey), $buffer.toHex(sharedKey));
        const otherEncapsulation = await $ml.kem.encapsulate(keys.publicKey);
        notEq_($buffer.toHex(otherEncapsulation.ciphertext), $buffer.toHex(ciphertext));
        notEq_($buffer.toHex(otherEncapsulation.sharedKey), $buffer.toHex(sharedKey));
    },

    async 'all KEM variants serialize and interoperate with node crypto' () {
        const variants: [TMlKemAlgorithm, number][] = [
            ['ML-KEM-512', 768], ['ML-KEM-768', 1_088], ['ML-KEM-1024', 1_568],
        ];
        for (const [algorithm, length] of variants) {
            const keys = await $ml.kem.generateKeyPair({ algorithm, extractable: true });
            const publicDer = await $ml.exportKey(keys.publicKey);
            const privateDer = await $ml.exportKey(keys.privateKey);
            const publicKey = await $ml.importPublicKey(publicDer, algorithm);
            const privateKey = await $ml.importPrivateKey(privateDer, algorithm);
            eq_(privateKey.extractable, false);
            const encapsulated = await $ml.kem.encapsulate(publicKey);
            eq_(encapsulated.ciphertext.length, length);
            eq_($buffer.toHex(await $ml.kem.decapsulate(encapsulated.ciphertext, privateKey)), $buffer.toHex(encapsulated.sharedKey));
            const nativePublic = native.createPublicKey({ key: Buffer.from(publicDer), format: 'der', type: 'spki' });
            const nativePrivate = native.createPrivateKey({ key: Buffer.from(privateDer), format: 'der', type: 'pkcs8' });
            const nativeEncapsulated = native.encapsulate(nativePublic);
            eq_($buffer.toHex(await $ml.kem.decapsulate(nativeEncapsulated.ciphertext, privateKey)), $buffer.toHex(nativeEncapsulated.sharedKey));
            eq_($buffer.toHex(native.decapsulate(nativePrivate, encapsulated.ciphertext)), $buffer.toHex(encapsulated.sharedKey));
        }
    },

    async 'default signatures reject modified messages signatures keys and contexts' () {
        const keys = await $ml.dsa.generateKeyPair();
        eq_(keys.publicKey.algorithm.name, 'ML-DSA-65');
        eq_(keys.privateKey.extractable, false);
        await assert.rejects($ml.exportKey(keys.privateKey), /not extractable/);
        const message = 'message with Unicode: \u00e4\u03bb';
        const opts = { context: 'dequanto:test:v1' };
        const signature = await $ml.dsa.sign(message, keys.privateKey, opts);
        eq_(signature.length, 3_309);
        eq_(await $ml.dsa.verify(message, signature, keys.publicKey, opts), true);
        eq_(await $ml.dsa.verify($buffer.fromString(message), signature, keys.publicKey, opts), true);
        eq_(await $ml.dsa.verify('different message', signature, keys.publicKey, opts), false);
        eq_(await $ml.dsa.verify(message, signature, keys.publicKey), false);
        eq_(await $ml.dsa.verify(message, signature, keys.publicKey, { context: 'different context' }), false);
        const changed = new Uint8Array(signature);
        changed[0] ^= 1;
        eq_(await $ml.dsa.verify(message, changed, keys.publicKey, opts), false);
        eq_(await $ml.dsa.verify(message, signature.slice(1), keys.publicKey, opts), false);
        const otherKeys = await $ml.dsa.generateKeyPair();
        eq_(await $ml.dsa.verify(message, signature, otherKeys.publicKey, opts), false);
        const emptySignature = await $ml.dsa.sign('', keys.privateKey);
        eq_(await $ml.dsa.verify(new Uint8Array(), emptySignature, keys.publicKey), true);
        const context = new Uint8Array(255).fill(1);
        eq_(await $ml.dsa.verify('', await $ml.dsa.sign('', keys.privateKey, { context }), keys.publicKey, { context }), true);
        await assert.rejects($ml.dsa.sign('', keys.privateKey, { context: new Uint8Array(256) }), /255/);
        await assert.rejects($ml.dsa.verify('', emptySignature, keys.publicKey, { context: '\u00e4'.repeat(128) }), /255/);
    },

    async 'all DSA variants serialize and interoperate with node crypto' () {
        const message = new Uint8Array([0, 1, 127, 128, 255]);
        const variants: [TMlDsaAlgorithm, number][] = [
            ['ML-DSA-44', 2_420], ['ML-DSA-65', 3_309], ['ML-DSA-87', 4_627],
        ];
        for (const [algorithm, length] of variants) {
            const keys = await $ml.dsa.generateKeyPair({ algorithm, extractable: true });
            const publicDer = await $ml.exportKey(keys.publicKey);
            const privateDer = await $ml.exportKey(keys.privateKey);
            const publicKey = await $ml.importPublicKey(publicDer, algorithm);
            const privateKey = await $ml.importPrivateKey(privateDer, algorithm);
            const signature = await $ml.dsa.sign(message, privateKey);
            eq_(signature.length, length);
            eq_(await $ml.dsa.verify(message, signature, publicKey), true);
            const nativePublic = native.createPublicKey({ key: Buffer.from(publicDer), format: 'der', type: 'spki' });
            const nativePrivate = native.createPrivateKey({ key: Buffer.from(privateDer), format: 'der', type: 'pkcs8' });
            eq_(native.verify(null, message, nativePublic, signature), true);
            eq_(await $ml.dsa.verify(message, native.sign(null, message, nativePrivate), publicKey), true);
        }
    },

    async 'reject wrong key families roles algorithms and malformed inputs' () {
        const kem = await $ml.kem.generateKeyPair();
        const dsa = await $ml.dsa.generateKeyPair();
        await assert.rejects($ml.kem.encapsulate(kem.privateKey), /public key/);
        await assert.rejects($ml.kem.decapsulate(new Uint8Array(), kem.publicKey), /private key/);
        await assert.rejects($ml.kem.encapsulate(dsa.publicKey), /algorithm/);
        await assert.rejects($ml.dsa.sign('message', kem.privateKey), /algorithm/);
        await assert.rejects($ml.dsa.sign('message', dsa.publicKey), /private key/);
        await assert.rejects($ml.dsa.verify('message', new Uint8Array(), dsa.privateKey), /public key/);
        await assert.rejects($ml.kem.generateKeyPair({ algorithm: 'RSA-OAEP' as any }), /algorithm/);
        await assert.rejects($ml.dsa.generateKeyPair({ algorithm: 'ML-KEM-768' as any }), /algorithm/);
        const marker = 'synthetic-sensitive-input';
        const invalid = { value: marker, toString: () => marker } as any;
        const safeError = (error: Error) => !error.message.includes(marker);
        await assert.rejects($ml.dsa.sign(invalid, dsa.privateKey), safeError);
        await assert.rejects($ml.dsa.verify('', invalid, dsa.publicKey), safeError);
        await assert.rejects($ml.kem.decapsulate(invalid, kem.privateKey), safeError);
        await assert.rejects($ml.importPrivateKey(invalid, 'ML-DSA-65'), safeError);
        await assert.rejects($ml.importPrivateKey($buffer.fromString(marker), 'ML-DSA-65'), safeError);
        await assert.rejects($ml.importPublicKey(await $ml.exportKey(dsa.publicKey), 'ML-KEM-768'));
    },

    async 'unsupported runtimes and backend errors do not fall back or disclose inputs' () {
        const subtle = globalThis.crypto.subtle;
        const original = subtle.generateKey;
        const originalEncapsulate = (subtle as any).encapsulateBits;
        try {
            (subtle as any).encapsulateBits = undefined;
            await assert.rejects($ml.kem.generateKeyPair(), /ML-KEM key generation is not supported by this runtime/);
            (subtle as any).encapsulateBits = originalEncapsulate;
            subtle.generateKey = (async () => {
                const error = new Error('synthetic-sensitive-input');
                error.name = 'NotSupportedError';
                throw error;
            }) as typeof original;
            await assert.rejects($ml.kem.generateKeyPair(), /ML-KEM key generation is not supported by this runtime/);
            await assert.rejects($ml.dsa.generateKeyPair(), /ML-DSA key generation is not supported by this runtime/);
            subtle.generateKey = (async () => { throw new Error('synthetic-sensitive-input'); }) as typeof original;
            await assert.rejects($ml.dsa.generateKeyPair(), error => error.message === 'ML-DSA key generation failed' && error.cause == null);
        } finally {
            subtle.generateKey = original;
            (subtle as any).encapsulateBits = originalEncapsulate;
        }
    },
});
