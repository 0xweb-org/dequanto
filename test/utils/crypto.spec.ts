import { UTest } from 'atma-utest';
import { $abiCoder } from 'dequanto/abi/$abiCoder';
import { $contract } from 'dequanto/utils/$contract';
import { File } from 'atma-io'
import { Fixtures } from '../Fixtures';
import { $cryptoImpl } from 'dequanto/utils/$crypto';
import { $buffer } from 'dequanto/utils/$buffer';
import { $logger } from 'dequanto/utils/$logger';
import alot from 'alot';
import { strict as assert } from 'assert';
import { createCipheriv, createDecipheriv, createHash, scryptSync } from 'crypto';

const implementations = [
    new $cryptoImpl.Node(),
    new $cryptoImpl.Web(),
];

UTest.create({
    $config: { timeout: 60_000 },

    async 'should reject malformed inputs without exposing credentials' () {
        const marker = 'synthetic-sensitive-value';
        let coerced = false;
        const invalid = {
            secret: marker,
            toString() { coerced = true; return marker; },
        };
        const originalError = console.error;
        const logs: unknown[][] = [];
        console.error = (...args) => { logs.push(args); };
        try {
            for (const impl of implementations) {
                for (const value of [invalid, [marker], -123_456n, 123, true, null, undefined]) {
                    const input = value as any;
                    const safeError = (error: Error) => !error.message.includes(marker)
                        && !error.message.includes('123456');
                    await assert.rejects(impl.hmac('message', { secret: input, algorithm: 'SHA-256' }), safeError);
                    await assert.rejects(impl.hmac(input, { secret: 'valid secret', algorithm: 'SHA-256' }), safeError);
                    await assert.rejects(impl.sha1(input), safeError);
                    await assert.rejects(impl.sha256(input), safeError);
                    await assert.rejects(impl.encrypt(input, { password: 'valid password' }), safeError);
                    await assert.rejects(impl.decrypt(input, { password: 'valid password' }), safeError);
                }
                await assert.rejects(impl.encrypt('message', { password: marker, secret: marker }),
                    error => error.message === 'Provide exactly one of password or secret');
            }
            assert.throws(() => $buffer.ensure(invalid as any), /Unexpected buffer type: object/);
            assert.throws(() => $buffer.ensure(-123_456n), error => !error.message.includes('123456'));
            eq_(logs.length, 0);
            eq_(coerced, false);
        } finally {
            console.error = originalError;
        }
    },

    async 'should derive explicit passwords even when they look like raw keys' () {
        const password = '0x' + 'ab'.repeat(32);
        const message = 'explicit password';
        for (const sender of implementations) {
            for (const keyDerivation of ['scrypt', 'sha256'] as const) {
                const encrypted = await sender.encrypt(message, { password, keyDerivation });
                const offset = keyDerivation === 'scrypt' ? 20 : 0;
                const key = keyDerivation === 'scrypt'
                    ? scryptSync(password, encrypted.slice(4, 20), 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1_024 * 1_024 })
                    : createHash('sha256').update(password, 'utf8').digest();
                const decipher = createDecipheriv('aes-256-gcm', key, encrypted.slice(offset, offset + 16));
                decipher.setAuthTag(encrypted.slice(-16));
                eq_($buffer.toString($buffer.concat([decipher.update(encrypted.slice(offset + 16, -16)), decipher.final()])), message);
                for (const receiver of implementations) {
                    eq_(await receiver.decrypt(encrypted, { password, keyDerivation, encoding: 'utf8' }), message);
                    await assert.rejects(receiver.decrypt(encrypted, { secret: password, keyDerivation }));
                }
            }
            const legacy = await sender.encrypt(message, { secret: 'normal password' });
            eq_(await sender.decrypt(legacy, { password: 'normal password', encoding: 'utf8' }), message);
        }
    },

    async 'should reject missing ambiguous or invalid credentials' () {
        for (const impl of implementations) {
            for (const opts of [{}, { password: 'password', secret: 'secret' }, { password: '' }, { password: null }, { password: new Uint8Array(32) }, { secret: null }, { secret: new Uint8Array() }]) {
                await assert.rejects(impl.encrypt('data', opts as any));
                await assert.rejects(impl.decrypt(new Uint8Array(64), opts as any));
            }
        }
    },

    async 'should exchange Base64 ciphertext without losing binary data' () {
        const secret = new Uint8Array(32).fill(9);
        for (const algorithm of ['aes-256-gcm', 'aes-256-ctr'] as const) {
            for (const sender of implementations) {
                // Cover every byte value and all three Base64 padding cases.
                for (const length of [256, 257, 258]) {
                    const message = Uint8Array.from({ length }, (_, i) => i % 256);
                    const encrypted = await sender.encrypt(message, { secret, algorithm, encoding: 'base64' });
                    eq_(Buffer.from(encrypted, 'base64').toString('base64'), encrypted);
                    for (const receiver of implementations) {
                        eq_(await receiver.decrypt(encrypted, { secret, algorithm, inputEncoding: 'base64', encoding: 'hex' }), $buffer.toHex(message));
                        eq_(await receiver.decrypt(encrypted, { secret, algorithm, inputEncoding: 'base64', encoding: 'base64' }), Buffer.from(message).toString('base64'));
                    }
                }
            }
        }
        for (const impl of implementations) {
            const encrypted = await impl.encrypt('salted password data', { secret: 'password', encoding: 'base64' });
            eq_(await impl.decrypt(encrypted, { secret: 'password', inputEncoding: 'base64', encoding: 'utf8' }), 'salted password data');
            for (const invalid of ['***=', 'abc', 'a===', 'abcd=']) {
                await assert.rejects(impl.decrypt(invalid, { secret, inputEncoding: 'base64' }), /Invalid Base64/);
            }
        }
    },

    async 'should warn only for deprecated UTF-8 ciphertext output' () {
        const originalWarn = $logger.warn;
        const warnings: string[] = [];
        $logger.warn = message => { warnings.push(message); };
        try {
            for (const impl of implementations) {
                const secret = new Uint8Array(32).fill(4);
                const encrypted = await impl.encrypt('plaintext', { secret, encoding: 'base64' });
                eq_(await impl.decrypt(encrypted, { secret, inputEncoding: 'base64', encoding: 'utf8' }), 'plaintext');
            }
            eq_(warnings.length, 0);
            for (const impl of implementations) {
                eq_(typeof await impl.encrypt('plaintext', { secret: new Uint8Array(32), encoding: 'utf8' }), 'string');
            }
            eq_(warnings.length, 2);
            eq_(warnings.every(message => message.includes('deprecated') && message.includes('base64')), true);
        } finally {
            $logger.warn = originalWarn;
        }
    },

    async 'should derive salted password keys interoperably' () {
        const secret = 'a longer password with Unicode: \u00e4\u03bb';
        const message = 'private data';
        for (const sender of implementations) {
            const encrypted = await sender.encrypt(message, { secret });
            eq_($buffer.toHex(encrypted.slice(0, 4)), '0x64717301');
            eq_(encrypted.length, 4 + 16 + 16 + message.length + 16);
            const salt = encrypted.slice(4, 20);
            // Independent native derivation/decryption verifies the persisted format and work factors.
            const key = scryptSync(secret, salt, 32, { N: 131_072, r: 8, p: 1, maxmem: 256 * 1_024 * 1_024 });
            const decipher = createDecipheriv('aes-256-gcm', key, encrypted.slice(20, 36));
            decipher.setAuthTag(encrypted.slice(-16));
            eq_($buffer.toString($buffer.concat([decipher.update(encrypted.slice(36, -16)), decipher.final()])), message);
            for (const receiver of implementations) {
                eq_(await receiver.decrypt($buffer.toHex(encrypted), { secret, keyDerivation: 'scrypt', encoding: 'utf8' }), message);
                await assert.rejects(receiver.decrypt(encrypted, { secret: 'wrong password' }));
                const tampered = new Uint8Array(encrypted);
                tampered[4] ^= 1;
                await assert.rejects(receiver.decrypt(tampered, { secret }));
                const badVersion = new Uint8Array(encrypted);
                badVersion[3] = 2;
                await assert.rejects(receiver.decrypt(badVersion, { secret }), /header/);
                for (const length of [4, 19, 20, 36, 52]) {
                    await assert.rejects(receiver.decrypt(encrypted.slice(0, length), { secret }));
                }
                await assert.rejects(receiver.decrypt(encrypted, { secret, keyDerivation: 'sha256' }));
            }
            const other = await sender.encrypt(message, { secret });
            notEq_($buffer.toHex(other.slice(4, 20)), $buffer.toHex(salt));
        }
    },

    async 'should support scrypt with CTR and preserve raw hex keys' () {
        const [node, web] = implementations;
        const secret = 'password';
        const encrypted = await node.encrypt('legacy cipher with new KDF', { secret, algorithm: 'aes-256-ctr' });
        eq_(await web.decrypt(encrypted, { secret, algorithm: 'aes-256-ctr', encoding: 'utf8' }), 'legacy cipher with new KDF');
        const key = new Uint8Array(32).fill(7);
        const hex = $buffer.toHex(key);
        for (const impl of implementations) {
            const raw = await impl.encrypt('raw key', { secret: hex });
            eq_(raw.length, 16 + 7 + 16);
            eq_(await node.decrypt(raw, { secret: key, encoding: 'utf8' }), 'raw key');
            await assert.rejects(impl.encrypt('data', { secret, keyDerivation: 'unknown' as any }));
            await assert.rejects(impl.decrypt(raw, { secret, keyDerivation: 'unknown' as any }));
        }
    },

    async 'should exchange GCM and CTR ciphertexts between implementations' () {
        const secret = new Uint8Array(32).fill(3);
        const message = 'A message spanning multiple AES blocks: 0123456789abcdef';
        for (const algorithm of [undefined, 'aes-256-gcm', 'aes-256-ctr'] as const) {
            for (const sender of implementations) {
                const encrypted = await sender.encrypt(message, { secret, algorithm, encoding: 'hex' });
                eq_($buffer.fromHex(encrypted).length, message.length + 16 + (algorithm === 'aes-256-ctr' ? 0 : 16));
                for (const receiver of implementations) {
                    eq_(await receiver.decrypt(encrypted, { secret, algorithm, encoding: 'utf8' }), message);
                }
            }
        }
    },

    async 'should read legacy CTR and Web Crypto GCM layouts' () {
        const secret = 'legacy password';
        const key = createHash('sha256').update(secret).digest();
        const iv = new Uint8Array(16).fill(0xff);
        const message = 'Legacy data spanning multiple blocks to exercise counter carry';
        const cipher = createCipheriv('aes-256-ctr', key, iv);
        const ctr = $buffer.concat([iv, cipher.update(message), cipher.final()]);
        const webKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
        const gcm = $buffer.concat([iv, new Uint8Array(await crypto.subtle.encrypt(
            { name: 'AES-GCM', iv }, webKey, $buffer.fromString(message)
        ))]);
        for (const impl of implementations) {
            eq_(await impl.decrypt(ctr, { secret, keyDerivation: 'sha256', algorithm: 'aes-256-ctr', encoding: 'utf8' }), message);
            eq_(await impl.decrypt(gcm, { secret, keyDerivation: 'sha256', encoding: 'utf8' }), message);
            await assert.rejects(impl.decrypt(ctr, { secret }));
            await assert.rejects(impl.decrypt(gcm, { secret }));
            // Explicit legacy encryption stays readable without a salt/header by old consumers.
            for (const algorithm of ['aes-256-gcm', 'aes-256-ctr'] as const) {
                const legacy = await impl.encrypt(message, { secret, keyDerivation: 'sha256', algorithm });
                const decipher = createDecipheriv(algorithm, key, legacy.slice(0, 16));
                if (algorithm === 'aes-256-gcm') {
                    (decipher as import('crypto').DecipherGCM).setAuthTag(legacy.slice(-16));
                }
                const ciphertext = algorithm === 'aes-256-gcm' ? legacy.slice(16, -16) : legacy.slice(16);
                eq_($buffer.toString($buffer.concat([decipher.update(ciphertext), decipher.final()])), message);
            }
        }
    },

    async 'should reject unauthenticated GCM data and invalid keys' () {
        const secret = new Uint8Array(32).fill(1);
        for (const sender of implementations) {
            const encrypted = await sender.encrypt('authenticated message', { secret });
            for (const receiver of implementations) {
                eq_(await receiver.decrypt(encrypted, { secret, encoding: 'utf8' }), 'authenticated message');
                await assert.rejects(receiver.decrypt(encrypted, { secret: new Uint8Array(32).fill(2) }));
                for (const index of [0, 16, encrypted.length - 1]) {
                    const tampered = new Uint8Array(encrypted);
                    tampered[index] ^= 1;
                    await assert.rejects(receiver.decrypt(tampered, { secret }));
                }
                for (const length of [0, 16, 32, encrypted.length - 1]) {
                    await assert.rejects(receiver.decrypt(encrypted.slice(0, length), { secret }));
                }
            }
            await assert.rejects(sender.encrypt('message', { secret: new Uint8Array(16) }));
            await assert.rejects(sender.encrypt('message', { secret, algorithm: 'unknown' as any }));
        }
    },

    async 'should calculate HMAC with raw keys' () {
        // RFC 2202 and RFC 4231, test case 1.
        let vectors = [
            { algorithm: 'SHA-1' as const, hash: '0xb617318655057264e28bc0b6fb378c8ef146be00' },
            { algorithm: 'SHA-256' as const, hash: '0xb0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7' },
            { algorithm: 'SHA-512' as const, hash: '0x87aa7cdea5ef619d4ff0b4241a1d6cb02379f4e2ce4ec2787ad0b30545e17cde' +
                'daa833b7d6b8a702038b274eaea3f4e4be9d914eeb61f1702e696c203a126854' },
        ];
        for (let crypto of implementations) {
            for (let { algorithm, hash } of vectors) {
                let secret = new Uint8Array(20).fill(0x0b);
                eq_(await crypto.hmac('Hi There', { secret, algorithm, encoding: 'hex' }), hash);
                let bytes = await crypto.hmac('Hi There', { secret, algorithm });
                eq_(bytes instanceof Uint8Array, true);
                eq_($buffer.toHex(bytes), hash);
                eq_($buffer.toHex(await crypto.hmac($buffer.fromString('Hi There'), {
                    secret, algorithm, encoding: 'binary',
                })), hash);
            }
            // RFC 2202, test case 2: text key without AES key derivation.
            eq_(await crypto.hmac('what do ya want for nothing?', {
                secret: 'Jefe', algorithm: 'SHA-1', encoding: 'hex',
            }), '0xeffcdf6ae5eb2fa2d27416d5f184df9c259a7c79');
        }
    },

    async 'should hash with SHA-1' () {
        let vectors = [
            { message: '', hash: '0xda39a3ee5e6b4b0d3255bfef95601890afd80709' },
            { message: 'abc', hash: '0xa9993e364706816aba3e25717850c26c9cd0d89d' },
            { message: 'abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq', hash: '0x84983e441c3bd26ebaae4aa1f95129e5e54670f1' },
        ];
        for (let crypto of implementations) {
            for (let { message, hash } of vectors) {
                eq_(await crypto.sha1(message, { encoding: 'hex' }), hash);
                let bytes = await crypto.sha1(message);
                eq_(bytes instanceof Uint8Array, true);
                eq_(bytes.length, 20);
                eq_($buffer.toHex(bytes), hash);
                eq_($buffer.toHex(await crypto.sha1($buffer.fromString(message), { encoding: 'binary' })), hash);
            }
        }
    },

    async 'should encrypt' () {
        let fixtures = {
            'simple signature': [
                {
                    message: 'hello world',
                    key: 'mypassword',
                }
            ]
        };

        await Fixtures.walk(fixtures, async ([{ message, key }]) => {

            await alot(implementations).forEachAsync(async $crypto => {

                let encrypted = await $crypto.encrypt(message, { secret: key });
                let decrypted = await $crypto.decrypt(encrypted, { secret: key, encoding: 'utf8' });
                eq_(message, decrypted);

            }).toArrayAsync({ threads: 1 })

        });
    }
})
