import { $buffer } from './$buffer';

export type TMlKemAlgorithm = 'ML-KEM-512' | 'ML-KEM-768' | 'ML-KEM-1024';
export type TMlDsaAlgorithm = 'ML-DSA-44' | 'ML-DSA-65' | 'ML-DSA-87';
export type TMlAlgorithm = TMlKemAlgorithm | TMlDsaAlgorithm;

export interface IMlKeyOptions<TAlgorithm extends TMlAlgorithm> {
    algorithm?: TAlgorithm;
    /** Allow private-key export. Defaults to false; public keys remain exportable. */
    extractable?: boolean;
}

export interface IMlSignatureOptions {
    /** Optional domain-separation context, at most 255 bytes. Strings are UTF-8. */
    context?: string | Uint8Array;
}

/**
 * Native post-quantum operations: Node.js 24.7+ or a supporting browser.
 * Non-empty ML-DSA contexts require Node.js 24.8+.
 * No fallback to classical algorithms is performed on unsupported runtimes.
 *
 * @example
 * const keys = await $ml.kem.generateKeyPair();
 * const { ciphertext, sharedKey } = await $ml.kem.encapsulate(keys.publicKey);
 * const recipientKey = await $ml.kem.decapsulate(ciphertext, keys.privateKey);
 *
 * @example
 * const keys = await $ml.dsa.generateKeyPair();
 * const signature = await $ml.dsa.sign('message', keys.privateKey);
 * const valid = await $ml.dsa.verify('message', signature, keys.publicKey);
 */
export namespace $ml {
    export namespace kem {
        /** Defaults to ML-KEM-768. This establishes keys; it does not authenticate the sender. */
        export async function generateKeyPair(opts: IMlKeyOptions<TMlKemAlgorithm> = {}): Promise<CryptoKeyPair> {
            const algorithm = opts.algorithm ?? 'ML-KEM-768';
            utils.requireAlgorithm(algorithm, KEM_ALGORITHMS);
            return utils.run('ML-KEM key generation', async subtle => {
                utils.requireKem(subtle);
                return subtle.generateKey(algorithm, opts.extractable ?? false, ['encapsulateBits', 'decapsulateBits']);
            });
        }

        /** Send ciphertext to the recipient; keep the 32-byte sharedKey secret. */
        export async function encapsulate(publicKey: CryptoKey): Promise<{ ciphertext: Uint8Array, sharedKey: Uint8Array }> {
            const algorithm = utils.keyAlgorithm(publicKey, 'public', KEM_ALGORITHMS);
            return utils.run('ML-KEM encapsulation', async subtle => {
                utils.requireKem(subtle);
                const result = await subtle.encapsulateBits(algorithm, publicKey);
                return { ciphertext: new Uint8Array(result.ciphertext), sharedKey: new Uint8Array(result.sharedKey) };
            });
        }

        /**
         * Modified ciphertexts of the correct length can yield a different secret without throwing
         * (ML-KEM implicit rejection). Use an authenticated protocol / AEAD to detect this.
         */
        export async function decapsulate(ciphertext: Uint8Array, privateKey: CryptoKey): Promise<Uint8Array> {
            utils.requireBytes(ciphertext);
            const algorithm = utils.keyAlgorithm(privateKey, 'private', KEM_ALGORITHMS);
            return utils.run('ML-KEM decapsulation', async subtle => {
                utils.requireKem(subtle);
                return new Uint8Array(await subtle.decapsulateBits(algorithm, privateKey, ciphertext));
            });
        }
    }

    export namespace dsa {
        /** Defaults to ML-DSA-65. These signatures are not Ethereum ECDSA signatures. */
        export async function generateKeyPair(opts: IMlKeyOptions<TMlDsaAlgorithm> = {}): Promise<CryptoKeyPair> {
            const algorithm = opts.algorithm ?? 'ML-DSA-65';
            utils.requireAlgorithm(algorithm, DSA_ALGORITHMS);
            return utils.run('ML-DSA key generation', subtle =>
                subtle.generateKey(algorithm, opts.extractable ?? false, ['sign', 'verify']));
        }

        /** Signs the message directly, without application-level prehashing. Strings are UTF-8. */
        export async function sign(message: string | Uint8Array, privateKey: CryptoKey, opts: IMlSignatureOptions = {}): Promise<Uint8Array> {
            const name = utils.keyAlgorithm(privateKey, 'private', DSA_ALGORITHMS);
            const data = utils.messageBytes(message);
            const context = utils.contextBytes(opts.context);
            return utils.run('ML-DSA signing', async subtle =>
                new Uint8Array(await subtle.sign({ name, context }, privateKey, data)));
        }

        /** Returns false for invalid signatures. Invalid arguments and runtime failures reject. */
        export async function verify(message: string | Uint8Array, signature: Uint8Array, publicKey: CryptoKey, opts: IMlSignatureOptions = {}): Promise<boolean> {
            utils.requireBytes(signature);
            const name = utils.keyAlgorithm(publicKey, 'public', DSA_ALGORITHMS);
            const data = utils.messageBytes(message);
            const context = utils.contextBytes(opts.context);
            return utils.run('ML-DSA verification', subtle => subtle.verify({ name, context }, publicKey, signature, data));
        }
    }

    /** Export public keys as SPKI DER and extractable private keys as PKCS#8 DER. */
    export async function exportKey(key: CryptoKey): Promise<Uint8Array> {
        utils.requireAlgorithm(key?.algorithm?.name, ALL_ALGORITHMS);
        if (key.type !== 'public' && key.type !== 'private') {
            throw new Error('Expected an ML public or private key');
        }
        if (!key.extractable) {
            throw new Error('Key is not extractable');
        }
        return utils.run('ML key export', async subtle =>
            new Uint8Array(await subtle.exportKey(key.type === 'public' ? 'spki' : 'pkcs8', key)));
    }

    export async function importPublicKey(data: Uint8Array, algorithm: TMlAlgorithm): Promise<CryptoKey> {
        utils.requireBytes(data);
        utils.requireAlgorithm(algorithm, ALL_ALGORITHMS);
        return utils.run('ML public-key import', subtle =>
            subtle.importKey('spki', data, algorithm, true, [KEM_ALGORITHMS.includes(algorithm) ? 'encapsulateBits' : 'verify']));
    }

    export async function importPrivateKey(data: Uint8Array, algorithm: TMlAlgorithm, opts: { extractable?: boolean } = {}): Promise<CryptoKey> {
        utils.requireBytes(data);
        utils.requireAlgorithm(algorithm, ALL_ALGORITHMS);
        return utils.run('ML private-key import', subtle =>
            subtle.importKey('pkcs8', data, algorithm, opts.extractable ?? false, [KEM_ALGORITHMS.includes(algorithm) ? 'decapsulateBits' : 'sign']));
    }
}

const KEM_ALGORITHMS: readonly string[] = ['ML-KEM-512', 'ML-KEM-768', 'ML-KEM-1024'];
const DSA_ALGORITHMS: readonly string[] = ['ML-DSA-44', 'ML-DSA-65', 'ML-DSA-87'];
const ALL_ALGORITHMS = [...KEM_ALGORITHMS, ...DSA_ALGORITHMS];

// Local declarations for modern Web Crypto methods absent from older TypeScript DOM typings.
interface IMlSubtleCrypto {
    generateKey(algorithm: string, extractable: boolean, usages: string[]): Promise<CryptoKeyPair>;
    encapsulateBits(algorithm: string, key: CryptoKey): Promise<{ ciphertext: ArrayBuffer, sharedKey: ArrayBuffer }>;
    decapsulateBits(algorithm: string, key: CryptoKey, ciphertext: Uint8Array): Promise<ArrayBuffer>;
    sign(algorithm: { name: string, context?: Uint8Array }, key: CryptoKey, data: Uint8Array): Promise<ArrayBuffer>;
    verify(algorithm: { name: string, context?: Uint8Array }, key: CryptoKey, signature: Uint8Array, data: Uint8Array): Promise<boolean>;
    exportKey(format: 'spki' | 'pkcs8', key: CryptoKey): Promise<ArrayBuffer>;
    importKey(format: 'spki' | 'pkcs8', data: Uint8Array, algorithm: string, extractable: boolean, usages: string[]): Promise<CryptoKey>;
}

namespace utils {
    export async function run<T>(operation: string, fn: (subtle: IMlSubtleCrypto) => Promise<T>): Promise<T> {
        let provider = globalThis.crypto;
        if (provider?.subtle == null && typeof process !== 'undefined' && process.versions?.node != null) {
            provider = (await import('crypto')).webcrypto as unknown as Crypto;
        }
        if (provider?.subtle == null) {
            throw new Error('ML cryptography requires native Web Crypto support');
        }
        try {
            return await fn(provider.subtle as unknown as IMlSubtleCrypto);
        } catch (error) {
            // Do not expose native error messages or causes that may contain input/key material.
            if (error?.name === 'NotSupportedError') {
                throw new Error(`${operation} is not supported by this runtime`);
            }
            throw new Error(`${operation} failed`);
        }
    }

    export function requireKem(subtle: IMlSubtleCrypto): void {
        if (typeof subtle.encapsulateBits !== 'function' || typeof subtle.decapsulateBits !== 'function') {
            const error = new Error('ML-KEM is unavailable');
            error.name = 'NotSupportedError';
            throw error;
        }
    }

    export function requireAlgorithm(algorithm: string, allowed: readonly string[]): void {
        if (!allowed.includes(algorithm)) {
            throw new Error('Unsupported ML algorithm');
        }
    }

    export function keyAlgorithm(key: CryptoKey, type: 'public' | 'private', allowed: readonly string[]): string {
        requireAlgorithm(key?.algorithm?.name, allowed);
        if (key.type !== type) {
            throw new Error(`Expected an ML ${type} key`);
        }
        return key.algorithm.name;
    }

    export function requireBytes(data: Uint8Array): void {
        if (!(data instanceof Uint8Array)) {
            throw new Error('Expected Uint8Array input');
        }
    }

    export function messageBytes(data: string | Uint8Array): Uint8Array {
        if (typeof data === 'string') {
            return $buffer.fromString(data);
        }
        requireBytes(data);
        return data;
    }

    export function contextBytes(context?: string | Uint8Array): Uint8Array | undefined {
        if (context == null) {
            return undefined;
        }
        const bytes = messageBytes(context);
        if (bytes.length > 255) {
            throw new Error('ML-DSA context must not exceed 255 bytes');
        }
        return bytes;
    }
}
