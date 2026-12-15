import '../env/BigIntSerializer'
import di from 'a-di';
import memd from 'memd';
import { class_Dfr, class_EventEmitter, obj_extend } from 'atma-utils';

import { $bigint } from 'dequanto/utils/$bigint';
import { $txData } from 'dequanto/utils/$txData';

import { $logger } from 'dequanto/utils/$logger';
import { $promise } from 'dequanto/utils/$promise';
import { $account } from 'dequanto/utils/$account';
import { $gas } from 'dequanto/utils/$gas';
import { $require } from 'dequanto/utils/$require';
import { $contract } from 'dequanto/utils/$contract';
import { $error } from 'dequanto/utils/$error';

import type { Web3Client } from 'dequanto/clients/Web3Client';
import { TxDataBuilder } from './TxDataBuilder';
import { TxLogger } from './TxLogger';
import { EoAccount, Erc4337Account, IAccount, SafeAccount, TAccount } from "dequanto/models/TAccount";
import { TAddress } from 'dequanto/models/TAddress';
import { Web3ClientFactory } from 'dequanto/clients/Web3ClientFactory';
import { TPlatform } from 'dequanto/models/TPlatform';
import { ClientErrorUtil } from 'dequanto/clients/utils/ClientErrorUtil';
import { ITxLogItem } from './receipt/ITxLogItem';
import { TxLogParser } from './receipt/TxLogParser';

import { ISafeServiceTransport } from 'dequanto/safe/transport/ISafeServiceTransport';
import { SigFileTransport } from './sig-transports/SigFileTransport';
import { PromiseEvent } from 'dequanto/class/PromiseEvent';
import { $sig } from 'dequanto/utils/$sig';
import { TEth } from 'dequanto/models/TEth';
import { SafeServiceTypes } from 'dequanto/safe/types/SafeServiceTypes';
import { ChainAccountService } from 'dequanto/ChainAccountService';
import { $is } from 'dequanto/utils/$is';
import { ITxWriterAccountAgent, ITxWriterAgent, TxWriterAccountAgents } from './agents/TxWriterAccountAgents';
import { TxWriterSigners } from './sig-transports/TxWriterSigners';
import { $abi } from 'dequanto/abi/$abi';



export interface ITxWriterEvents {
    transactionHash (hash: TEth.Hex)
    receipt (receipt: TEth.TxReceipt)
    confirmation (confNumber: number, receipt: TEth.TxReceipt)
    error (error: Error)
    sent ()
    log (message: string)
    safeTxProposed (safeTx: SafeServiceTypes.ProposeTransactionProps)
}
export interface ITxWriterEmitter {
    onSent: PromiseLike<string | TEth.Hex>
    onCompleted: PromiseLike<TEth.TxReceipt>

    tx: ITxWriterTransaction
    receipt:  TEth.TxReceipt

    on (event: keyof ITxWriterEvents, callback: Function): any | this
}

export interface ITxWriterTransaction {
    timestamp: number
    confirmations: number,
    hash?: TEth.Hex
    timeout?: NodeJS.Timer
    receipt?: TEth.TxReceipt
    error?: Error
    knownLogs?: ITxLogItem[]
}
export interface ITxWriterOptions {
    /** Original call wrapped by this writer. Kept in memory, excluded from serialization. */
    parentWriter?: TxWriter
    timeout?: number | boolean
    retries?: number
    retryDelay?: number
    safeTransport?: ISafeServiceTransport

    /** Tx data will be saved to the store, e.g. a file, and wait until the signature appears in the store */
    sigTransport?: string

    /** Optionally disable waiting for the transport response */
    sigTransportWait?: boolean

    /** Save the tx data to the file (before agents run, if any) */
    txOutput?: string

    /** Proceed the Tx up to the signature */
    signOnly?: boolean

    /** Provide a pre-signed signature for this transaction data */
    signature?: TEth.Hex

    /**
     * The callback is executed on error to allow building a new tx for resubmission
     * @param tx - current TxWriter object
     * @param error - current Error with receipt(if any)
     * @param errCount - num of errors already handled
     */
    onErrorRebuild? (tx: TxWriter, error: Error & { receipt?: TEth.TxReceipt }, errCount: number): Promise<TxDataBuilder>

    /**
     * Do not log Transaction states (start, receipt, etc)
     */
    silent?: boolean


    /**
     * Custom agent to process the transaction data
     */
    agent?: ITxWriterAgent
}

const DEFAULTS: ITxWriterOptions = {};

export class TxWriter extends class_EventEmitter<ITxWriterEvents> implements ITxWriterEmitter {

    onSent = new class_Dfr<string | TEth.Hex>();
    onCompleted = new class_Dfr<TEth.TxReceipt>();
    onSaved = new class_Dfr<string>();

    onSigned = new class_Dfr<TEth.Hex>();

    receipt: TEth.TxReceipt

    onConfirmed (waitForCount: number): Promise<string> {
        let promise = new class_Dfr();
        if (this.tx.confirmations >= waitForCount) {
            promise.resolve(this.tx.hash);
        } else {
            this.confirmationAwaiters.push({
                count: waitForCount,
                promise
            });
        }
        return promise as any;
    }

    wait (): Promise<TEth.TxReceipt> {
        return this.onCompleted as any as Promise<TEth.TxReceipt>;
    }

    id = Math.round(Math.random() * 10**10) + '';
    tx: ITxWriterTransaction = null

    txs: ITxWriterTransaction[] = []
    options: ITxWriterOptions;
    parentWriter?: TxWriter;


    private logger: TxLogger;
    private confirmationAwaiters = [] as { count: number, promise }[]

    protected constructor (
        public client: Web3Client,
        public builder: TxDataBuilder,
        public account: TAccount
    ) {
        super();

        this.options = obj_extend({}, DEFAULTS);
        this.logger = new TxLogger(this.id, this.getSenderName(), this.builder);
    }

    public send (options?: ITxWriterOptions): this {
        if (this.tx == null) {
            this.logger.logStart();

            this.onCompleted.defer();
            this.onSent.defer();

            // was not sent
            if (options) {
                const { parentWriter, ...writerOptions } = options;
                this.parentWriter = parentWriter ?? this.parentWriter;
                this.options = obj_extend(this.options, writerOptions);
            }
            this.sendTxInner();
        }
        return this;
    }

    public async call() {
        let tx = await this.builder.getTxData(this.client);
        let result = await this.client.call(tx);
        return result;
    }

    protected write (options?: ITxWriterOptions) {
        if (this.builder?.config?.send !== 'manual') {
            this.send(options);
        }
    }

    private async sendTxInner () {
        if (this.options?.txOutput != null) {
            // handle none blockchain
            await this.saveTxAndExit()
            return;
        }

        let sender = await this.getSender();
        if (sender.type === 'impersonated') {
            $require.eq(this.client.platform, 'hardhat', `${sender.name ?? sender.address} impersonating a user for invalid platform`);
            await this.debugEnsureBalance(sender.address);
            await this.client.debug.impersonateAccount(sender.address);
        }

        let globalAgent = DEFAULTS.agent;
        let accountAgent = TxWriterAccountAgents.get(this.account);
        if (globalAgent != null || accountAgent != null) {
            let innerWriter: ITxWriterEmitter;
            try {
                if (globalAgent != null) {
                    // Try global agent first
                    innerWriter = await globalAgent.process(sender, this.account, this);
                }
                if (innerWriter == null && accountAgent!= null) {
                    // If not processed by global agent, try account agent
                    innerWriter = await accountAgent.process(sender, this.account, this);
                }
            } catch (error) {
                this.onCompleted.reject(error);
                return;
            }
            if (innerWriter != null) {
                this.pipeInnerWriter(innerWriter);
                return;
            }
        }
        let time = Date.now();
        try {
            await Promise.all([
                this.builder.ensureNonce(),
                this.builder.ensureGas(),
            ]);
        } catch (error) {
            this.onCompleted.reject(error);
            return;
        }

        let key = sender?.key;
        let signedTxBuffer = key == null
            ? null
            : await this.builder.signToString(sender.key);

        if (signedTxBuffer == null && sender?.signer) {
            if (typeof sender.signer === 'string') {
                let signer = $require.notNull(
                    TxWriterSigners.get(sender?.signer),
                    `Signer not registered ${sender.signer} for ${sender.name}`
                );

                let tx = $txData.getJson(this.builder.data, this.client);
                let data = tx.data || tx.input;
                let abi = data ? $abi.findAbiByData(data, this.builder.abi) : null;
                signedTxBuffer = await signer.signTransaction(sender, tx, abi)
            } else {
                $require.Function(sender.signer.eth_signTransaction, `eth_signTransaction function is undefined for ${sender.name}`)
                let tx = $txData.getJson(this.builder.data, this.client);
                signedTxBuffer = await sender.signer.eth_signTransaction(tx);
            }
        }

        if (signedTxBuffer == null) {
            if (this.options?.sigTransport != null) {
                let transport = di.resolve(SigFileTransport);
                let shouldWait = this.options?.sigTransportWait !== false;
                let { signed, path } = await transport.create(this.options.sigTransport, this.builder, { wait: shouldWait });
                if (path) {
                    this.onSaved.resolve(path);
                }
                if (shouldWait === false) {
                    return;
                }
            }
            if (this.options?.signature) {
                let tx = $txData.getJson(this.builder.data, this.client);
                signedTxBuffer = await $sig.TxSerializer.serialize(tx, this.options.signature);
            }
        }
        let tx = <TxWriter['tx']> {
            timestamp: Date.now(),
            confirmations: 0,
            hash: null,
            receipt: null,
            timeout: null as NodeJS.Timeout,
        };
        tx.timeout = this.startTimer(tx);
        this.tx = tx;
        this.txs.push(tx);

        let promiseEvent: PromiseEvent<TEth.TxReceipt>;
        if (signedTxBuffer != null) {

            this.onSigned.resolve(signedTxBuffer);
            if (this.options?.signOnly === true) {
                this.onCompleted.reject(new Error(`SIGN_ONLY: Tx not completed as only signature is awaited`));
                return;
            }
            promiseEvent = this
                .client
                .sendSignedTransaction(signedTxBuffer);

        } else {
            let txData = this.builder.getTxData(this.client);
            promiseEvent = this
                .client
                .sendTransaction(txData);
        }
        promiseEvent
            .once('transactionHash', hash => {
                if (tx.hash === hash) {
                    return;
                }
                if (tx.hash != null && tx.timeout != null) {
                    // network has reaccepted the tx, restart previous timeout
                    this.clearTimer(tx);
                    tx.timeout = this.startTimer(tx);
                }

                tx.hash = hash;
                this.onSent.resolve(hash);
                this.emit('transactionHash', hash);
                if (this.client.platform !== 'hardhat') {
                    this.emit('log', `Tx hash: ${hash}`);
                }
            })
            // .on('confirmation', (confNumber, receipt) => {
            //     tx.hash = receipt.transactionHash ?? tx.hash;
            //     this.onSent.resolve();
            //     this.emit('confirmation', confNumber, receipt);
            //     this.emit('log', `Tx confirmation received for ${tx.hash}. Confirmations: ${confNumber}`);

            //     let arr = this.confirmationAwaiters;
            //     for (let i = 0; i < arr.length; i++) {
            //         if (confNumber >= arr[i].count) {
            //             arr[i].promise.resolve();
            //             arr.splice(i, 1);
            //             i--;
            //         }
            //     }
            // })
            .on('error', (error: Error & {data?, transactionHash?}) => {

                this.onSent.reject(error);
                this.onCompleted.reject(error);

                this.clearTimer(tx);
                this.logger.logError(error);
                this.emit('error', error);
                this.emit('log', `Tx ERROR "${error.message}"`);
            })
            .then(async receipt => {
                this.clearTimer(tx);

                try {
                    await this.extractLogs(receipt, tx);
                } catch (error) {
                    console.error('Logs error', error);
                }

                try {
                    tx.receipt = receipt;
                    tx.hash = receipt.transactionHash ?? tx.hash;

                    this.receipt = receipt;
                    this.logger.logReceipt(receipt, Date.now() - time);
                    this.onSent.resolve();
                    this.emit('receipt', receipt);

                    let hash = tx.hash;
                    let status = receipt.status;
                    let gasFormatted = $gas.formatUsed(this.builder.data, <any>receipt);

                    let message = `${status ? '✓' : '✕'} ${gasFormatted} ${hash}`;
                    this.emit('log', message);

                    this.onCompleted.resolve(receipt);
                } catch (error) {
                    console.error('FATAL ERROR', error);
                    throw error;
                }

            }, async (err: Error & { receipt?: TEth.TxReceipt, data, transactionHash? }) => {
                if (err.data != null && this.builder.abi != null) {
                    err.data = $contract.decodeCustomError(err.data, this.builder.abi);
                    $error.normalizeEvmCustomError(err);
                }

                this.logger.log(`Tx errored ${err.message}`);

                this.clearTimer(tx);
                tx.error = err;
                tx.hash = err.transactionHash ?? tx.receipt?.transactionHash ?? tx.hash;

                const options = this.options ?? {};

                if (err.receipt?.status !== 1) {
                    // read reason
                    // let rpc = await this.client.getRpc();
                    // let tx = await this.client.getTransaction(err.receipt.transactionHash);

                    // try {
                    //     let result = await rpc.eth_call(tx, tx.blockNumber);
                    // } catch (err) {
                    //     $logger.log('CALL ERROR', err);
                    // }
                }

                if (ClientErrorUtil.IsInsufficientFunds(err)) {
                    if (this.builder.config?.gasFunding) {
                        this.fundAccountAndResend().catch (err => {
                            this.onCompleted.reject(err);
                        });
                        return;
                    }
                    if (options.retries == null) {
                        options.retries = 1;
                        options.retryDelay = 5000;
                        // If insufficient funds this is can be due to the blockchain hasn't confirmed some incoming transactions
                    }
                }

                let isNonceToLow = ClientErrorUtil.IsNonceTooLow(err);
                let isNonceToHigh = ClientErrorUtil.IsNonceTooHigh(err);
                if (isNonceToHigh || isNonceToLow) {
                    if (options.retries == null) {
                        options.retries = 1;
                    }
                    let nonce = this.builder.data.nonce;
                    // reset nonce
                    await this.builder.setNonce();
                    let newNonce = Number(this.builder.data.nonce);
                    this.logger.log(`Nonce[${Number(nonce)}] was too ${ isNonceToLow ? 'low' : 'high'}. Retries left: ${options.retries}. New nonce: ${newNonce}`);
                }

                let submitsCount = this.txs.length;
                let submitsMax = (options.retries ?? 0) + 1;

                if (ClientErrorUtil.IsUnderpriced(err)) {
                    if (options.retries == null) {
                        options.retries = 1;
                    }
                    // Increase the price ratio and the
                    this.builder.increaseGas(1.5);
                    this.logger.log(`Underpriced: gas increased: retried ${submitsCount}/${options.retries ?? 0}`);
                    submitsMax = Math.max(2, submitsMax);
                }

                if (submitsCount < submitsMax) {
                    let ms = options.retryDelay ?? 3000;
                    let waitMs = ms * submitsCount;
                    $logger.log(`Tx retry in ${waitMs}ms`);
                    await $promise.wait(waitMs);

                    let onErrorRebuild = options.onErrorRebuild;
                    if (onErrorRebuild != null) {
                        let txBuilder = await onErrorRebuild(this, err, submitsCount);
                        if (txBuilder != null) {
                            this.builder = txBuilder;
                        }
                    }
                    this.resubmit({ increaseGas: false });
                    return;
                }

                this.onCompleted.reject(err);
            });
    }

    public catch (fn) {
        return this.onCompleted.catch(fn);
    }

    private async getSender (): Promise<EoAccount> {
        let account = this.account;

        let sender = $account.getSender(account);
        if (sender.key == null && (sender.type == null || sender.type === 'eoa')) {
            /** check the encrypted storage. In case no key is found, assume the target node contains unlocked or locked account */
            let addressOrName = sender.address ?? sender.name;
            let service = di.resolve(ChainAccountService);
            let fromStorage = await service.get(addressOrName, { platform: this.client.platform });
            if (fromStorage) {
                sender = fromStorage as EoAccount;
            }
        }
        return sender;
    }
    private getSenderName () {
        let sender = $account.getSender(this.account);
        return (sender.name as any) ?? sender.address;
    }

    private async extractLogs(receipt: TEth.TxReceipt, tx: TxWriter['tx']) {
        let parser = di.resolve(TxLogParser);
        let logs = await parser.parse(receipt, {
            platform: this.client.network,
            abi: this.builder.abi,
        });
        tx.knownLogs = logs.filter(x => x != null);
    }

    private async fundAccountAndResend () {
        let gasFunding = this.builder.config.gasFunding;
        let sender = $account.getSender(this.account);
        await this.builder.setGas({
            gasEstimation: true,
            from: sender.address
        });

        let { gas } = this.builder.data;
        let gasPrice = TxDataBuilder.getGasPrice(this.builder);


        let LITTLE_BIT_MORE = 1.3;
        let wei = $bigint.multWithFloat(gasPrice * BigInt(gas as any), LITTLE_BIT_MORE);

        let fundTx = await this.transferNative(gasFunding, sender.address, wei);
        await fundTx.onCompleted;
        // account was funded resubmit the tx
        this.resubmit();
    }
    private startTimer (tx: TxWriter['tx']): NodeJS.Timeout {
        let timeout = this.options?.timeout
        let ms: number;
        if (typeof timeout === 'boolean') {
            if (timeout === false) {
                // Timeout was disabled
                return null;
            }
            ms = this.client.TIMEOUT;
        } else {
            ms = timeout ?? this.client.TIMEOUT;
        }

        return setTimeout(() => {
            if (this.txs.length > 3) {
                let hashes = this.txs.map(x => x.hash).join(', ')
                this.onCompleted.reject(new Error(`${this.txs.length} retries timed out, with hashes: ${ hashes }`))
                return;
            }
            tx.error = new Error(`Timed out ${ms}ms`);
            this.resubmit()
        }, ms);
    }
    private clearTimer (tx: TxWriter['tx']) {
        if (tx.timeout) {
            clearTimeout(tx.timeout as any);
            tx.timeout = null;
        }
    }
    private resubmit ({ increaseGas = true}: { increaseGas?: boolean} = {}) {
        if (increaseGas !== false) {
            this.builder.increaseGas(1.1);
        }
        this.sendTxInner();
    }
    private pipeInnerWriter (innerWriter: ITxWriterEmitter) {
        innerWriter.onCompleted.then(
            (receipt) => {
                this.tx = innerWriter.tx;
                this.receipt = receipt;
                this.onCompleted.resolve(receipt);
            },
            (error) => {
                this.onCompleted.reject(error);
            }
        );
        innerWriter.onSent.then(
            (hash) => this.onSent.resolve(hash),
            (error) => this.onSent.reject(error)
        );
        innerWriter.on('error', error => this.emit('error', error));
        innerWriter.on('log', message => this.emit('log', message));
    }

    /** Use this transfer also in case of additional account funding */
    public async transferNative (from: EoAccount, to: TAddress, amount: bigint): Promise<TxWriter> {
        let txBuilder = new TxDataBuilder(this.client, from, {
            to: to,
            value: $bigint.toHex(amount)
        });

        let GAS = 21000;
        await Promise.all([
            txBuilder.setGas({ gasLimit: GAS }),
            txBuilder.setNonce(),
        ]);
        return TxWriter.write(this.client, txBuilder, from);
    }

    toJSON (): TTxWriterJson {
        let account = this.account;
        let accountJson: string | any;
        if (typeof account !== 'string') {
            accountJson = JSON.parse(JSON.stringify(account)) as (EoAccount | SafeAccount | Erc4337Account);
            // Clean any KEY to prevent leaking. When resubmitted if one is required should be taken from the storage
            if ('operator' in accountJson) {
                delete accountJson.operator.key;
            } else {
                delete accountJson.key;
            }
        } else {
            accountJson = account;
        }
        return {
            id: this.id,
            platform: this.client.platform,
            options: this.options,
            account: accountJson,
            txs: this.txs,
            builder: this.builder.toJSON(),
        };
    }

    /**
     * Saves the transaction data for later reuse or blockchain submission.
     */
    async saveTxAndExit (additionalProperties?) {
        let path = this.options?.txOutput;
        $require.notNull(path, 'Save tx data to the file, but the path is undefined');
        await this.builder.save(path, additionalProperties);
        this.onSent.resolve(path);
        this.onSaved.resolve(path);
        this.onCompleted.reject(new Error(`Transaction is not submitted to the blockchain. It has been saved to "${path}". Subscribe to the "onSaved" promise instead`))
    }

    static async fromJSON (json: TTxWriterJson, client?: Web3Client, account?: TAccount): Promise<TxWriter> {
        client = client ?? Web3ClientFactory.get(json.platform);

        account = account ?? json.account;

        let builder = TxDataBuilder.fromJSON(client, account, {
            config: json.builder.config,
            tx: json.builder.tx,
        });
        let writer = TxWriter.create(client, builder, account, json.options);
        let txs = json.txs;

        writer.id = json.id;
        writer.tx = txs[txs.length - 1];
        writer.txs = txs;
        writer.receipt = txs.find(x =>x.receipt)?.receipt;

        return writer;
    }

    static async fromTxHash (client: Web3Client, hash: TEth.Hex): Promise<TxWriter> {
        let txData = await client.getTransaction(hash);
        let txReceipt = await client.getTransactionReceipt(hash);
        let account = await TxWriter.prepareAccount(txData.from);

        let builder = TxDataBuilder.fromJSON(client, account, {
            config: null,
            tx: txData
        });
        let writer = TxWriter.create(client, builder, account);
        writer.tx = {
            hash: hash,
            receipt: txReceipt,
            confirmations: null,
            timestamp: null,
        };
        writer.txs = [ writer.tx ];
        writer.receipt = txReceipt;

        return writer;
    }


    static write (
        client: Web3Client,
        builder: TxDataBuilder,
        account: IAccount,
        options?: ITxWriterOptions
    ): TxWriter {
        let writer = new TxWriter(client, builder, account);
        writer.parentWriter = options?.parentWriter;
        writer.write(options);
        return writer;
    }

    static create (
        client: Web3Client,
        builder: TxDataBuilder,
        account: TAccount,
        options?: ITxWriterOptions
    ): TxWriter {
        const writer = new TxWriter(client, builder, account);
        writer.parentWriter = options?.parentWriter;
        return writer;
    }

    static async writeTxData (
        client: Web3Client,
        data: Partial<TEth.TxLike>,
        accountMix: TAccount,
        options?: ITxWriterOptions
    ): Promise<TxWriter> {
        let account = await TxWriter.prepareAccount(accountMix);
        let txBuilder = new TxDataBuilder(client, account, data);

        if (await TxWriter.hasAgent(account) === false) {
            await Promise.all([
                txBuilder.ensureGas(),
                txBuilder.ensureNonce(),
            ]);
        }

        let w = new TxWriter(client, txBuilder, account);
        w.send(options);
        return w;
    }

    static async prepareAccount (mix: TAccount | TAccount[]): Promise<IAccount> {
        const account = Array.isArray(mix)
            ? mix[0]
            : mix;
        if (typeof account !== 'string') {
            return account;
        }
        let service = di.resolve(ChainAccountService);
        let stored = await service.get(account);
        if (stored != null) {
            return stored;
        }
        if ($is.Address(account)) {
            return {
                address: account
            };
        }
        throw new Error(`Account ${account} not found`);
    }

    static async hasAgent (account: IAccount): Promise<boolean> {
        return DEFAULTS.agent != null || TxWriterAccountAgents.get(account) != null;
    }

    static defaultOptions (options: ITxWriterOptions) {
        obj_extend(DEFAULTS, options);
    }

    static DEFAULTS = DEFAULTS

    @memd.deco.memoize()
    async debugEnsureBalance (address: TEth.Address) {
        await this.client.debug.setBalance(address, BigInt(1e18));
    }
}

export type TTxWriterJson = {
    id: string
    platform: TPlatform
    options: ITxWriterOptions
    account: TAccount
    txs: TxWriter['txs']
    builder: ReturnType<TxDataBuilder['toJSON']>
};


