import { UTest } from 'atma-utest';
import { TestNode } from '../hardhat/TestNode';
import { $address } from 'dequanto/utils/$address';
import { $sig } from 'dequanto/utils/$sig';
import { $rpc } from 'dequanto/rpc/$rpc';
import { Fixtures } from '../Fixtures';
import { HardhatProvider } from 'dequanto/hardhat/HardhatProvider';
import { TxDataBuilder } from 'dequanto/txs/TxDataBuilder';
import { TEth } from 'dequanto/models/TEth';
import { $crypto } from 'dequanto/utils/$crypto';
import { $config } from 'dequanto/utils/$config';
import { strict as assert } from 'assert';


const account = {
    // hardhat
    key: `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80`,
    address: $address.toChecksum(`0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266`),
} as const;
const accounts = [
    account,
    { address: '0x70997970c51812dc3a010c7d01b50e0d17dc79c8' }
];
const hhProvider = new HardhatProvider();

UTest.create({
    async 'sign and recover raw data'() {

        let fixtures = {
            'simple signature': [
                [
                    '0xd9eba16ed0ecae432b71fe008c98cc872bb4cc214d3220a36f365326cf807d68', {
                        r: '0xa461f509887bd19e312c0c58467ce8ff8e300d3c1a90b608a760c5b80318eaf1',
                        s: '0x5fe57c96f9175d6cd4daad4663763baa7e78836e067d0163e9a2ccf2ff753f5b',
                        v: 27
                    }
                ], [
                    '0x9a74cb859ad30835ffb2da406423233c212cf6dd78e6c2c98b0c9289568954ae', {
                        r: '0xc4d8bcda762d35ea79d9542b23200f46c2c1899db15bf929bbacaf609581db08',
                        s: '0x31538374a01206517edd934e474212a0f1e2d62e9a01cd64f1cf94ea2e098849',
                        v: 28n,
                    }
                ]
            ]
        };

        await Fixtures.walk(fixtures, async ([hex, sig]) => {

            let result = $sig.$ec.sign(hex, account);
            eq_(result.v, sig.v);
            eq_(result.r, sig.r);
            eq_(result.s, sig.s);

            let recovered = $sig.recover(hex, result);
            eq_(recovered, account.address);
        });
    },
    async 'sign and recover an EIP message'() {

        let fixtures = {
            'sign data': [
                ['hello world', '0xa461f509887bd19e312c0c58467ce8ff8e300d3c1a90b608a760c5b80318eaf15fe57c96f9175d6cd4daad4663763baa7e78836e067d0163e9a2ccf2ff753f5b1b'],
                ['🥵', '0x05c99bbbe9fac3ad61721a815d19d6771ad39f3e8dffa7ae7561358f20431d8e7f9e1d487c77355790c79c6eb0b0d63690f690615ef99ee3e4f25eef0317d0701b'],
                ['0x68656c6c6f20776f726c64', '0xa461f509887bd19e312c0c58467ce8ff8e300d3c1a90b608a760c5b80318eaf15fe57c96f9175d6cd4daad4663763baa7e78836e067d0163e9a2ccf2ff753f5b1b'],
                [
                    new Uint8Array([104, 101, 108, 108, 111, 32, 119, 111, 114, 108, 100,]), '0xa461f509887bd19e312c0c58467ce8ff8e300d3c1a90b608a760c5b80318eaf15fe57c96f9175d6cd4daad4663763baa7e78836e067d0163e9a2ccf2ff753f5b1b'
                ]
            ]
        };

        await Fixtures.walk(fixtures, async ([challenge, sig], i) => {
            let result = $sig.$ec.$eip191.signMessage(challenge, account);
            eq_(result.signature, sig);

            let recovered = $sig.recoverMessage(challenge, result);
            eq_(recovered, account.address);
        });
    },
    async 'raw EIP signing as in Web3'() {

        let message, sigWeb3, sig;

        message = 'Hello';
        sigWeb3 = `0xe32cf451f505232ec3f0b45f02557a533fda06e276409122401c6ca2d685b5db01efcbff91155deca263dc374492c47fe554965353d4390e005f29b4df2732741c`;
        sig = $sig.$ec.$eip191.signMessage(message, account);
        eq_(sigWeb3, sig.signature);

        message = `0x1068d820836fa57318e7c3f50d39ef3af08579db1bc9c6371e61549d91de09da`;
        sigWeb3 = `0x0627add09c7e557708e5c83b123e42145e75af77c98f69cd42ea861783fea4d85f2cbb4c4f6d24c3bfcd2d4fe1352ec53e3ad57c8590787a8bba1ec5ba2a04b81b`;

        sig = $sig.$ec.$eip191.signMessage(message, account);
        eq_(sigWeb3, sig.signature);
    },

    'serialize transactions': {
        async 'eip 1559'() {
            const base = {
                chainId: 1,
                to: accounts[1].address,
                nonce: 785,
                value: 10n ** 18n,
            };
            const baseEip1559 = {
                ...base,
                maxFeePerGas: 2n * 10n ** 9n,
                maxPriorityFeePerGas: 2n * 10n ** 9n,
            };
            let fixtures = {
                'simple base tx': [
                    {
                        ...baseEip1559
                    },
                    '0x02ef0182031184773594008477359400809470997970c51812dc3a010c7d01b50e0d17dc79c8880de0b6b3a764000080c0'
                ],
                'zero values': [
                    {
                        type: 2,
                        to: accounts[1].address,
                        nonce: 0n,
                        chainId: 1,
                        maxFeePerGas: 0n,
                        maxPriorityFeePerGas: 0n,
                        value: 0n,
                    },
                    '0x02dd01808080809470997970c51812dc3a010c7d01b50e0d17dc79c88080c0'
                ],
                'minumum': [
                    [
                        {
                            chainId: 1,
                            maxFeePerGas: 1n,
                        },
                        '0x02c90180800180808080c0'
                    ],
                    [
                        {
                            chainId: 1,
                            type: 2,
                        },
                        '0x02c90180808080808080c0'
                    ],
                ],
                'access list': [
                    {
                        ...baseEip1559,
                        accessList: [
                            {
                                address: '0x0000000000000000000000000000000000000000',
                                storageKeys: [
                                    '0x0000000000000000000000000000000000000000000000000000000000000001',
                                    '0x60fdd29ff912ce880cd3edaf9f932dc61d3dae823ea77e0323f94adb9f6a72fe',
                                ],
                            },
                        ],
                    },
                    '0x02f88b0182031184773594008477359400809470997970c51812dc3a010c7d01b50e0d17dc79c8880de0b6b3a764000080f85bf859940000000000000000000000000000000000000000f842a00000000000000000000000000000000000000000000000000000000000000001a060fdd29ff912ce880cd3edaf9f932dc61d3dae823ea77e0323f94adb9f6a72fe'
                ],
                'with data': [
                    {
                        ...baseEip1559,
                        data: '0x1234'
                    },
                    '0x02f10182031184773594008477359400809470997970c51812dc3a010c7d01b50e0d17dc79c8880de0b6b3a7640000821234c0'
                ],
            };

            await Fixtures.walk(fixtures, async item => {
                let [tx, hex] = item;
                let txHex = $sig.TxSerializer.serialize(tx as any);
                eq_(txHex, hex);

                let txBack = $sig.TxDeserializer.deserialize(txHex);
                has_(txBack, tx);
            });
        }
    },

    async 'submit transactions'() {
        let hh = await TestNode.client('hardhat');
        let rpc = await hh.getRpc();
        let account = hhProvider.deployer(1);

        let txBase = {
            to: account.address,
            value: 0,
            gas: 21000,
            chainId: hh.chainId
        };

        return UTest.create({
            async 'type 0: Legacy'() {
                let tx = {
                    ...txBase,
                    nonce: await rpc.eth_getTransactionCount(account.address),
                    gasPrice: await rpc.eth_gasPrice(),
                };
                let rawTx = await $sig.signTx(tx, account);

                `> recover to same address`
                let address = await $sig.recoverTx(rawTx);
                eq_(account.address, address);

                `> submit transaction`
                let hash = await rpc.eth_sendRawTransaction(rawTx);
                let receipt = await $rpc.waitForReceipt(rpc, hash);
                eq_(receipt.status, 1)
            },
            async 'type 2: eip2930'() {
                let tx = {
                    ...txBase,
                    type: 1,
                    nonce: await rpc.eth_getTransactionCount(account.address),
                    gasPrice: await rpc.eth_gasPrice(),
                };
                let rawTx = await $sig.signTx(tx, account);

                `> recover to same address`
                let address = await $sig.recoverTx(rawTx);
                eq_(account.address, address);

                `> submit transaction`
                let hash = await rpc.eth_sendRawTransaction(rawTx);
                let receipt = await $rpc.waitForReceipt(rpc, hash);
                eq_(receipt.status, 1)
            },
            async 'type 3: eip1559'() {
                let tx = {
                    ...txBase,
                    type: 2,
                    nonce: await rpc.eth_getTransactionCount(account.address),
                    maxPriorityFeePerGas: 1,
                    maxFeePerGas: await rpc.eth_gasPrice(),
                };
                let rawTx = await $sig.signTx(tx, account);

                `> recover to same address`
                let address = await $sig.recoverTx(rawTx);
                eq_(account.address, address);

                `> submit transaction`
                let hash = await rpc.eth_sendRawTransaction(rawTx);
                let receipt = await $rpc.waitForReceipt(rpc, hash);
                eq_(receipt.status, 1)
            }
        })
    },
    async 'recover a tx from TxBuilder'() {
        let account = {
            address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
            key: '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80'
        } as const;
        let tx = {
            to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
            value: 1
        } as TEth.TxLike;

        return UTest.create({
            async 'sign tx'() {
                let hh = new HardhatProvider();
                let client = hh.client();
                let builder = TxDataBuilder.fromJSON(client, account, {
                    tx: { ...tx },
                    config: null
                });
                await builder.setNonce();
                await builder.setGas();
                let txData = builder.getTxData();

                let txRaw = await $sig.signTx(txData, account);
                let recovered = await $sig.recoverTx(txRaw);
                eq_(recovered, account.address);
            },
            async 'recover tx' () {
                let txRaw = `0x02f86c82053980843b9aca0084d8111c40827b0d9470997970c51812dc3a010c7d01b50e0d17dc79c80180c080a023710dc4562e3bd283ad4492fe4b11495c7c4dc8b35fbc47fd1ac50e1cc7bd14a02e2867b545932dea642b8c3f12ed975b7068ded94d3926ab3f0a6a0cdad7c8f6` as const;
                let recovered = await $sig.recoverTx(txRaw);
                eq_(recovered, account.address);
            },
            async 'recover from JSON'() {
                let json = {
                    tx: {
                        to: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
                        value: 1,
                        chainId: 1337,
                        nonce: '0x0',
                        maxFeePerGas: '0xd8111c40',
                        maxPriorityFeePerGas: '0x3b9aca00',
                        type: 2,
                        gas: 31501
                      },
                      signature: {
                        v: '0x0',
                        r: '0x23710dc4562e3bd283ad4492fe4b11495c7c4dc8b35fbc47fd1ac50e1cc7bd14',
                        s: '0x2e2867b545932dea642b8c3f12ed975b7068ded94d3926ab3f0a6a0cdad7c8f6'
                      },
                      account: { address: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266' }
                } as const;
                let txRaw = $sig.TxSerializer.serialize(json.tx, json.signature);
                let address = await $sig.recoverTx(txRaw);
                eq_(address, account.address);
            }
        });
    },
    async 'check with encrypted key' () {
        let account = $sig.$account.generate();
        let pss = '012345';
        const previousPin = $config.get('pin');
        const p1 = `p1:${await $crypto.encrypt(account.key, { secret: pss, keyDerivation: 'sha256', encoding: 'hex' })}` as const;
        const p2 = await $sig.$key.encrypt(account.key, pss);
        eq_(p2.startsWith('p2:'), true);
        try {
            for (const key of [p1, p2]) {
                const accountEncrypted = { address: account.address, key };
                $config.set('pin', pss);
                const signature = await $sig.signMessage('Hello', accountEncrypted);
                eq_(await $sig.recoverMessage('Hello', signature), account.address);
                eq_(await $sig.$account.getAddressFromKey(key), account.address);
                // The prefixed-PIN retry must retain the selected derivation.
                $config.set('pin', `prefix:${pss}`);
                eq_(await $sig.$account.getAddressFromKey(key), account.address);
                $config.set('pin', 'wrong password');
                await assert.rejects($sig.signMessage('Hello', accountEncrypted), /Invalid secret/);
            }
            $config.set('pin', pss);
            // Prefixes select the format explicitly; do not retry another derivation.
            await assert.rejects($sig.$account.getAddressFromKey(`p1:${p2.substring(3)}`), /Invalid secret/);
            await assert.rejects($sig.$account.getAddressFromKey(`p2:${p1.substring(3)}`), /Invalid secret/);
        } finally {
            $config.set('pin', previousPin);
        }
    },
    async 'check with encrypted key and hex password' () {
        const account = $sig.$account.generate();
        const password = '0x' + 'ab'.repeat(32);
        const previousPin = $config.get('pin');
        try {
            $config.set('pin', password);
            const p2 = await $sig.$key.encrypt(account.key, password);
            eq_(await $crypto.decrypt(p2.substring(3), { password, encoding: 'hex' }), account.key);
            eq_(await $sig.$account.getAddressFromKey(p2), account.address);
            // Older p1 keys may have treated a hex-looking PIN as a raw key.
            const p1 = `p1:${await $crypto.encrypt(account.key, { secret: password, keyDerivation: 'sha256', encoding: 'hex' })}` as const;
            eq_(await $sig.$account.getAddressFromKey(p1), account.address);
        } finally {
            $config.set('pin', previousPin);
        }
    },
    'accounts': {
        async 'get an address from a private key' () {
            let account = $sig.$account.generate();
            let address = await $sig.$account.getAddressFromKey(account.key);
            eq_(address, account.address);
        },
        async 'get an account from a private mnemonic' () {
            let account0 = await $sig.$account.fromMnemonic('test test test test test test test test test test test junk');
            eq_(account0.address, `0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266`);
            eq_(account0.key, `0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80`);
        }
    },
    async 'sign and recover' () {
        // Fixes tx + sig serialization before $rlp.encode (hexTrimmed from both sides)
        // 0x00fa5817585e9ef2ab7bb8e697324550bb52ff7f61c3d6cce9d42db15a739f00 => 0xfa5817585e9ef2ab7bb8e697324550bb52ff7f61c3d6cce9d42db15a739f
        // Must trim only at the start: 0xfa5817585e9ef2ab7bb8e697324550bb52ff7f61c3d6cce9d42db15a739f00
        const account = {
            key: '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
            address: '0x70997970C51812dc3A010C7d01b50e0d17dc79C8',
        } as any;
        const tx = {
            to: '0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0',
            chainId: 1337,
            data: '0xf18d03cc000000000000000000000000e7f1725e7734ce288f8367e1bb143e90bb3f05120000000000000000000000003c44cdddb6a900fa2b585dd299e03d12fa4293bc0000000000000000000000003c44cdddb6a900fa2b585dd299e03d12fa4293bc0000000000000000000000000000000000000000000000000000000000000001',
            maxFeePerGas: '0xa6e4a94b',
            maxPriorityFeePerGas: '0x53724e00',
            type: 2,
            gas: 576148,
            nonce: 48
        };
        let hh = new HardhatProvider();
        let client = hh.client();
        let builder = TxDataBuilder.fromJSON(client, account, {
            tx: { ...tx },
            config: null
        });
        let txData = builder.getTxData();

        let txRaw = await $sig.signTx(txData, account);

        let recovered = await $sig.recoverTx(txRaw);
        eq_(recovered, account.address);
    }
})
