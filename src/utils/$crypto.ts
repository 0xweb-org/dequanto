import { TEth } from 'dequanto/models/TEth';
import { $buffer } from './$buffer';
import { $require } from './$require';
import { $is } from './$is';
import { scryptAsync } from '@noble/hashes/scrypt';
import { $logger } from './$logger';

interface ICrypto {
    randomBytes(size: number): Uint8Array;
    randomUUID(): `${string}-${string}-${string}-${string}-${string}`;
    createECDH(curve: string)

    sha1 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding?: undefined | 'binary' }): Promise<Uint8Array>;
    sha1 (mix: string | TEth.Hex | Uint8Array, opts: { encoding: 'hex' }): Promise<TEth.Hex>;

    sha256 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding: 'hex' }): Promise<TEth.Hex>;
    sha256 (mix: string | TEth.Hex | Uint8Array): Promise<Uint8Array>;

    hmac(mix: string | TEth.Hex | Uint8Array, opts: IHmacParams & { encoding?: undefined | 'binary' }): Promise<Uint8Array>;
    hmac(mix: string | TEth.Hex | Uint8Array, opts: IHmacParams & { encoding: 'hex' }): Promise<TEth.Hex>;

    encrypt(buffer: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    encrypt(buffer: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding: 'hex' }): Promise<TEth.Hex>
    encrypt(buffer: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding: 'base64' }): Promise<string>
    /** @deprecated UTF-8 can corrupt ciphertext. Use base64, hex or binary instead. */
    encrypt(buffer: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding: 'utf8' }): Promise<string>

    decrypt(buffer: string | Uint8Array, opts: IDecryptionParams & { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    decrypt(buffer: string | Uint8Array, opts: IDecryptionParams & { encoding: 'hex' }): Promise<TEth.Hex>
    decrypt(buffer: string | Uint8Array, opts: IDecryptionParams & { encoding: 'utf8' | 'base64' }): Promise<string>
}

type IEncryptionParams = {

    /** Legacy password or the raw key. */
    secret?: string | Uint8Array

    /** Always interpreted as UTF-8 text and passed through the selected password KDF. */
    password?: string

    /** Defaults to AES-256-GCM. Select CTR explicitly for legacy, unauthenticated ciphertexts. */
    algorithm?: 'aes-256-gcm' | 'aes-256-ctr'
    /** Passwords default to salted scrypt. Use sha256 explicitly for old ciphertexts.
     * Raw Uint8Array / 32-byte hex keys bypass password derivation.
     */
    keyDerivation?: 'scrypt' | 'sha256'
    /** Output encoding. UTF-8 ciphertext output is deprecated; use base64 or hex. */
    encoding?: 'binary' | 'hex' | 'base64' | 'utf8'
}

type IDecryptionParams = IEncryptionParams & {
    /** Encoding of string ciphertext input; defaults to hex. */
    inputEncoding?: 'hex' | 'base64'
    /** Plaintext output encoding. UTF-8 is supported and is not deprecated. */
    encoding?: 'binary' | 'hex' | 'base64' | 'utf8'
}

interface IHmacParams {
    /** Raw key bytes, or text using the same input conversion as the hash helpers. */
    secret: string | Uint8Array
    algorithm: 'SHA-1' | 'SHA-256' | 'SHA-512'
    encoding?: 'binary' | 'hex'
}

type CipherAlgorithm = NonNullable<IEncryptionParams['algorithm']>;
// Preserve the existing Web Crypto GCM and Node CTR IV layout.
const IV_LENGTH = 16;
const TAG_LENGTH = 16;
const SALT_LENGTH = 16;
// Password format v1: [dqs, version=1][16-byte salt][existing IV/ciphertext/tag layout].
// These scrypt parameters belong to v1 and must not change without a new version.
const PASSWORD_HEADER = new Uint8Array([0x64, 0x71, 0x73, 1]);
const SCRYPT_PARAMS = { N: 131_072, r: 8, p: 1, maxmem: 256 * 1_024 * 1_024 };

abstract class CryptoBase implements ICrypto {
    abstract randomBytes(size: number): Uint8Array;
    abstract randomUUID(): `${string}-${string}-${string}-${string}-${string}`;
    abstract createECDH(curve: string)

    sha1 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    sha1 (mix: string | TEth.Hex | Uint8Array, opts: { encoding: 'hex' }): Promise<TEth.Hex>
    async sha1 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding?: 'hex' | 'binary' }) {
        let buffer = utils.toBuffer(mix);
        let hash = await this.sha1Inner(buffer);
        if (opts?.encoding === 'hex') {
            return $buffer.toHex(hash);
        }
        return hash;
    }

    sha256 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    sha256 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding: 'hex' }): Promise<TEth.Hex>
    async sha256 (mix: string | TEth.Hex | Uint8Array, opts?: { encoding?: 'hex' | 'binary' }) {
        const buffer = utils.toBuffer(mix);
        const hash = await this.sha256Inner(buffer);
        if (opts?.encoding === 'hex') {
            return $buffer.toHex(hash);
        }
        return hash;
    }

    hmac(mix: string | TEth.Hex | Uint8Array, opts: IHmacParams & { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    hmac(mix: string | TEth.Hex | Uint8Array, opts: IHmacParams & { encoding: 'hex' }): Promise<TEth.Hex>
    async hmac(mix: string | TEth.Hex | Uint8Array, opts: IHmacParams) {
        let buffer = utils.toBuffer(mix);
        let secret = utils.toBuffer(opts.secret);
        $require.gt(secret.length, 0, 'HMAC secret must be non-empty');
        let hash = await this.hmacInner(buffer, secret, opts.algorithm);
        if (opts.encoding === 'hex') {
            return $buffer.toHex(hash);
        }
        return hash;
    }

    encrypt(mix: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    encrypt(mix: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding: 'hex' }): Promise<TEth.Hex>
    encrypt(mix: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding: 'base64' }): Promise<string>
    /** @deprecated UTF-8 can corrupt ciphertext. Use base64, hex or binary instead. */
    encrypt(mix: string | TEth.Hex | Uint8Array, opts: IEncryptionParams & { encoding: 'utf8' }): Promise<string>
    async encrypt(mix: string | TEth.Hex | Uint8Array, opts: IEncryptionParams) {
        const buffer = utils.toBuffer(mix);
        $require.gt(buffer.length, 0, `Buffer to encrypt must be a non-empty`);
        const { secret, isPassword } = utils.getSecret(opts);
        const algorithm = utils.getAlgorithm(opts);
        const salted = utils.usesScrypt(opts, isPassword);
        const salt = salted ? this.randomBytes(SALT_LENGTH) : undefined;
        const bufferSecret = await this.prepareSecret(secret, isPassword, salt);
        $require.eq(bufferSecret.length, 32, 'AES-256 requires a 32-byte key');
        let encrypted = await this.encryptInner(buffer, bufferSecret, algorithm);
        if (salted) {
            encrypted = $buffer.concat([PASSWORD_HEADER, salt, encrypted]);
        }
        switch (opts.encoding) {
            case 'hex':
                return $buffer.toHex(encrypted);
            case 'base64':
                return $buffer.toBase64(encrypted);
            case 'utf8':
                $logger.warn('$crypto.encrypt: encoding "utf8" is deprecated and can corrupt ciphertext. Use "base64", "hex" or "binary" instead.');
                return $buffer.toString(encrypted);
            default:
                return encrypted;
        }
    }

    decrypt(buffer: string | Uint8Array, opts: IDecryptionParams & { encoding?: undefined | 'binary' }): Promise<Uint8Array>
    decrypt(buffer: string | Uint8Array, opts: IDecryptionParams & { encoding: 'hex' }): Promise<TEth.Hex>
    decrypt(buffer: string | Uint8Array, opts: IDecryptionParams & { encoding: 'utf8' | 'base64' }): Promise<string>
    async decrypt(mix: string | Uint8Array, opts: IDecryptionParams) {
        if (typeof mix !== 'string' && !(mix instanceof Uint8Array)) {
            throw new Error('Ciphertext must be a string or Uint8Array');
        }
        if (opts.inputEncoding != null && opts.inputEncoding !== 'hex' && opts.inputEncoding !== 'base64') {
            throw new Error(`Unsupported ciphertext encoding: ${opts.inputEncoding}`);
        }
        if (typeof mix === 'string' && opts.inputEncoding === 'base64') {
            mix = $buffer.fromBase64(mix);
        }
        let buffer = $buffer.ensure(mix);
        $require.gt(buffer?.length, 0, `Buffer to decrypt must be a non-empty`);
        const { secret, isPassword } = utils.getSecret(opts);
        const algorithm = utils.getAlgorithm(opts);
        let salt: Uint8Array;
        if (utils.usesScrypt(opts, isPassword)) {
            if (!PASSWORD_HEADER.every((byte, i) => buffer[i] === byte)) {
                throw new Error('Invalid password ciphertext header. For legacy data, select keyDerivation: "sha256" explicitly.');
            }
            salt = buffer.slice(PASSWORD_HEADER.length, PASSWORD_HEADER.length + SALT_LENGTH);
            buffer = buffer.slice(PASSWORD_HEADER.length + SALT_LENGTH);
        }
        $require.gt(buffer.length, IV_LENGTH + (algorithm === 'aes-256-gcm' ? TAG_LENGTH : 0), 'Invalid encrypted buffer length');
        const bufferSecret = await this.prepareSecret(secret, isPassword, salt);
        $require.eq(bufferSecret.length, 32, 'AES-256 requires a 32-byte key');
        let decrypted = await this.decryptInner(buffer, bufferSecret, algorithm);
        switch (opts.encoding) {
            case 'hex':
                return $buffer.toHex(decrypted);
            case 'base64':
                return $buffer.toBase64(decrypted);
            case 'utf8':
                return $buffer.toString(decrypted, 'utf8');
            default:
                return decrypted;
        }
    }

    protected abstract encryptInner (buffer: Uint8Array, secret: Uint8Array, algorithm: CipherAlgorithm): Promise<Uint8Array>;
    protected abstract decryptInner (buffer: Uint8Array, secret: Uint8Array, algorithm: CipherAlgorithm): Promise<Uint8Array>;
    protected abstract sha1Inner (buffer: Uint8Array): Promise<Uint8Array>;
    protected abstract hmacInner (buffer: Uint8Array, secret: Uint8Array, algorithm: IHmacParams['algorithm']): Promise<Uint8Array>;
    protected abstract sha256Inner (buffer: Uint8Array): Promise<Uint8Array>;

    protected async derivePassword (password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
        return scryptAsync(password, salt, { ...SCRYPT_PARAMS, dkLen: 32 });
    }

    private async prepareSecret (secret: string | Uint8Array, isPassword: boolean, salt?: Uint8Array): Promise<Uint8Array> {
        if (isPassword) {
            let buffer = $buffer.fromString(secret as string);
            if (salt != null) {
                return this.derivePassword(buffer, salt);
            }
            return await this.sha256Inner(buffer);
        }
        return $buffer.ensure(secret);
    }
}

namespace WebCryptoImpl {
    export class CryptoWeb extends CryptoBase {
        crypto = crypto;

        randomBytes(size: number) {
            let array = new Uint8Array(size);
            let rnd = this.crypto.getRandomValues(array);
            return rnd;
        }
        randomUUID() {
            return this.crypto.randomUUID() as `${string}-${string}-${string}-${string}-${string}`;
        }
        createECDH(curve: string) {
            /** use this.crypto.subtle.importKey */
            throw new Error("Method not implemented");
        }
        async encryptInner(buffer: Uint8Array, secret: Uint8Array, algorithm: CipherAlgorithm): Promise<Uint8Array> {
            const key = await this._getEncryptionKey(secret, algorithm);
            const iv = this.randomBytes(IV_LENGTH);
            const cipherText = await this.crypto.subtle.encrypt(
                this._getCipherParams(algorithm, iv),
                key,
                buffer
            );
            const encrypted = $buffer.concat([iv, new Uint8Array(cipherText)]);
            return encrypted;
        }
        async decryptInner(buffer: Uint8Array, secret: Uint8Array, algorithm: CipherAlgorithm): Promise<Uint8Array> {

            const key = await this._getEncryptionKey(secret, algorithm);
            const iv = buffer.slice(0, IV_LENGTH);
            const encrypted = buffer.slice(IV_LENGTH);

            const output = await this.crypto.subtle.decrypt(
                this._getCipherParams(algorithm, iv),
                key,
                encrypted
              );
            return new Uint8Array(output);
        }
        private _getCipherParams(algorithm: CipherAlgorithm, iv: Uint8Array): AesGcmParams | AesCtrParams {
            return algorithm === 'aes-256-gcm'
                ? { name: 'AES-GCM', iv, tagLength: TAG_LENGTH * 8 }
                : { name: 'AES-CTR', counter: iv, length: 128 };
        }
        private async _getEncryptionKey(secret: Uint8Array, algorithm: CipherAlgorithm): Promise<CryptoKey> {

            const secretKey = await this.crypto.subtle.importKey('raw', secret, {
                name: algorithm === 'aes-256-gcm' ? 'AES-GCM' : 'AES-CTR',
                length: 256,
            },
                false,
                ['encrypt', 'decrypt']
            );
            return secretKey;
        }
        protected async sha256Inner(buffer: Uint8Array): Promise<Uint8Array> {
            const arrayBuffer = await crypto.subtle.digest('SHA-256', buffer);
            return new Uint8Array(arrayBuffer);
        }
        protected async sha1Inner(buffer: Uint8Array): Promise<Uint8Array> {
            let arrayBuffer = await this.crypto.subtle.digest('SHA-1', buffer);
            return new Uint8Array(arrayBuffer);
        }
        protected async hmacInner(buffer: Uint8Array, secret: Uint8Array, algorithm: IHmacParams['algorithm']): Promise<Uint8Array> {
            let key = await this.crypto.subtle.importKey('raw', secret, {
                name: 'HMAC',
                hash: algorithm,
            }, false, ['sign']);
            let signature = await this.crypto.subtle.sign('HMAC', key, buffer);
            return new Uint8Array(signature);
        }
    }
}

namespace NodeCryptoImpl {
    export class CryptoNode extends CryptoBase {
        crypto: typeof import('crypto') = require('crypto');

        protected async derivePassword(password: Uint8Array, salt: Uint8Array): Promise<Uint8Array> {
            return new Promise((resolve, reject) => {
                this.crypto.scrypt(password, salt, 32, SCRYPT_PARAMS, (error, key) => {
                    if (error != null) {
                        reject(error);
                        return;
                    }
                    resolve(key);
                });
            });
        }

        randomBytes(size: number) {
            const bytes = this.crypto.randomBytes(size);
            return bytes;
        }
        randomUUID() {
            return this.crypto.randomUUID() as `${string}-${string}-${string}-${string}-${string}`;
        }
        createECDH(curve: string) {
            return this.crypto.createECDH(curve);
        }

        protected async encryptInner(buffer: Uint8Array, secret: Uint8Array, algorithm: CipherAlgorithm): Promise<Uint8Array> {
            $require.gt(buffer.length, 0, `Buffer to encrypt must be a non-empty`);

            const key = secret;
            const iv = this.crypto.randomBytes(IV_LENGTH);
            if (algorithm === 'aes-256-gcm') {
                const cipher = this.crypto.createCipheriv(algorithm, key, iv, { authTagLength: TAG_LENGTH });
                const ciphertext = $buffer.concat([cipher.update(buffer), cipher.final()]);
                return $buffer.concat([iv, ciphertext, cipher.getAuthTag()]);
            }
            const cipher = this.crypto.createCipheriv(algorithm, key, iv);

            const cipherText = cipher.update(buffer);
            const encrypted = $buffer.concat([iv, cipherText, cipher.final()]);
            return encrypted;
        }
        protected async decryptInner(buffer: Uint8Array, secret: Uint8Array, algorithm: CipherAlgorithm): Promise<Uint8Array> {
            const key = secret;
            const iv = buffer.slice(0, IV_LENGTH);
            if (algorithm === 'aes-256-gcm') {
                const decipher = this.crypto.createDecipheriv(algorithm, key, iv, { authTagLength: TAG_LENGTH });
                decipher.setAuthTag(buffer.slice(-TAG_LENGTH));
                return $buffer.concat([decipher.update(buffer.slice(IV_LENGTH, -TAG_LENGTH)), decipher.final()]);
            }
            const decipher = this.crypto.createDecipheriv(algorithm, key, iv);
            const cipherBuf = buffer.slice(IV_LENGTH);
            const output = $buffer.concat([decipher.update(cipherBuf), decipher.final()]);
            return output;
        }

        protected async sha256Inner(buffer: Uint8Array): Promise<Uint8Array> {
            return this.crypto.createHash('sha256').update(buffer).digest()
        }
        protected async sha1Inner(buffer: Uint8Array): Promise<Uint8Array> {
            return this.crypto.createHash('sha1').update(buffer).digest();
        }
        protected async hmacInner(buffer: Uint8Array, secret: Uint8Array, algorithm: IHmacParams['algorithm']): Promise<Uint8Array> {
            return this.crypto.createHmac(algorithm.replace('-', '').toLowerCase(), secret).update(buffer).digest();
        }
    }
}

export const $crypto: ICrypto = typeof crypto === "undefined"
    ? new NodeCryptoImpl.CryptoNode()
    : new WebCryptoImpl.CryptoWeb()
    ;

export const $cryptoImpl = {
    Web: WebCryptoImpl.CryptoWeb,
    Node: NodeCryptoImpl.CryptoNode,
};


namespace utils {
    export function getSecret(opts: IEncryptionParams): { secret: string | Uint8Array, isPassword: boolean } {
        if (opts.password != null) {
            if (opts.secret != null) {
                throw new Error(`Provide exactly one of password or secret`);
            }
            if (typeof opts.password !== 'string' || opts.password.length === 0) {
                throw new Error(`Password must be a non-empty string`);
            }
            return { secret: opts.password, isPassword: true };
        }

        const secret = opts.secret;
        if (secret == null
            || !(typeof secret === 'string' || secret instanceof Uint8Array)
            || secret.length === 0) {
            throw new Error(`Secret must be a non-empty string or Uint8Array`);
        }
        const isPassword = typeof secret === 'string' && !$is.HexBytes32(secret);
        return { secret, isPassword };
    }
    export function usesScrypt(opts: IEncryptionParams, isPassword: boolean): boolean {
        const derivation = opts.keyDerivation ?? 'scrypt';
        if (derivation !== 'scrypt' && derivation !== 'sha256') {
            throw new Error(`Unsupported key derivation: ${derivation}`);
        }
        return derivation === 'scrypt' && isPassword;
    }
    export function getAlgorithm(opts: IEncryptionParams): CipherAlgorithm {
        const algorithm = opts.algorithm ?? 'aes-256-gcm';
        if (algorithm !== 'aes-256-gcm' && algorithm !== 'aes-256-ctr') {
            throw new Error(`Unsupported encryption algorithm: ${algorithm}`);
        }
        return algorithm;
    }
    export function toBuffer (mix: string | TEth.Hex | Uint8Array) {
        if (typeof mix !== 'string' && !(mix instanceof Uint8Array)) {
            throw new Error('Crypto input must be a string or Uint8Array');
        }
        if (typeof mix === 'string' && $is.HexBytes32(mix) === false) {
            return $buffer.fromString(mix);
        }
        return $buffer.ensure(mix);
    }
}
