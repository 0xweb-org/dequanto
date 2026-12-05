# dequanto

[![Documentation](https://img.shields.io/badge/documentation-green.svg)](https://docs.0xweb.org/dequanto)
[![CircleCI](https://circleci.com/gh/0xweb-org/dequanto.svg?style=svg)](https://circleci.com/gh/0xweb-org/dequanto)
[![NPM version](https://badge.fury.io/js/dequanto.svg)](http://badge.fury.io/js/dequanto)

<p align="center">
    <img src="assets/background.jpg" alt="dequanto" />
</p>

`dequanto` is a TypeScript library for building applications and automation on Ethereum and other EVM-compatible networks. It combines typed smart contract clients, RPC connectivity, transaction management, and blockchain data tools in one toolkit.

Use it to build backend services, contract integrations, deployment scripts, event indexers, and tools for inspecting on-chain state. Browser applications can use its wallet and RPC integrations; code generation, filesystem storage, and local development workflows run in Node.js.

The library powers the contract wrappers used by the [0xweb CLI](https://github.com/0xweb-org/0xweb). Use **dequanto** from application code and **0xweb** from the terminal to install contract dependencies, generate clients, query contracts, and submit transactions. The CLI is optional when using the library directly.

## Capabilities

### Smart contract integration

- **Typed clients:** Generate TypeScript or JavaScript classes from ABIs, compiled artifacts, Solidity files, or contracts fetched from blockchain explorers. Methods, arguments, return values, and events are represented in the generated types.
- **Contract interaction:** Read contract state, submit writes, query historical events, and subscribe to new events through the same contract class.
- **Prebuilt wrappers:** Use included wrappers for common contracts, including OpenZeppelin contracts, ERC-20 tokens, WETH, and Safe.

### RPC connectivity and chain data

- **Node access:** Query balances, blocks, transactions, receipts, logs, and storage through a shared client API, or call the underlying RPC methods directly.
- **Endpoint management:** Configure pools of HTTP and WebSocket endpoints with request balancing, throttling, rate-limit handling, and retries.
- **Explorer integration:** Fetch ABIs, verified source code, contract creation metadata, and transaction or token data through supported explorer APIs.

### Transactions, accounts, and wallets

- **Transaction lifecycle:** Build transaction data, estimate gas, manage nonces and fees, sign, submit, and wait for receipts. Use `TxDataBuilder` and `TxWriter` directly when a generated contract method does not provide enough control.
- **Signing and wallets:** Work with local accounts, custom transaction signers, and browser wallet providers, including message and typed-data signing.
- **Specialized execution:** Integrations cover Safe multisignature transactions, ERC-4337 account abstraction, and Flashbots bundles. These flows require the corresponding network and service configuration.

### Event indexing and monitoring

- **Historical indexing:** Fetch and persist contract events with tracked block ranges so subsequent runs can reuse stored results and load missing ranges. `EventsIndexer` provides filesystem storage by default and accepts custom storage implementations.
- **Live monitoring:** Subscribe to contract events and monitor blocks or pending transactions where the RPC provider supports them.
- **Decoding:** Decode calldata and receipt logs using ABIs, including explorer-based ABI lookup for log emitters.

### Deployment, testing, and contract inspection

- **Deployments:** Deploy contracts, track deployment records, manage supported proxy deployments and upgrades, and submit source code for explorer verification.
- **Local development:** Use Hardhat integrations for compilation, local networks, and fork-based development and testing.
- **Storage inspection:** Parse Solidity storage layouts and read contract storage, including fields without public getters, using slot readers and generated storage accessors.
- **Bytecode and traces:** Inspect EVM opcodes, identify function selectors and event signatures, and load execution traces from RPC nodes that expose the required debug methods.

### Tokens and data utilities

- **Token services:** Resolve token metadata, query balances, transfer assets, and use integrations for price feeds and swaps. Availability depends on the configured chain and provider.
- **Name resolution:** Resolve blockchain names through providers such as ENS.
- **Ethereum data:** Encode and decode ABI and RLP data; work with addresses, hex values, signatures, hashes, and encryption helpers.
- **Numeric operations:** Use native `bigint` for integer amounts and `BigFloat` for mantissa-based decimal arithmetic.

## Choose an entry point

| Task | Start with |
| --- | --- |
| Integrate a specific contract | A generated client or a wrapper in [`prebuilt`](src/prebuilt) |
| Query a node or configure RPC endpoints | [`Web3ClientFactory`](src/clients/Web3ClientFactory.ts) and [`Web3Client`](src/clients/Web3Client.ts) |
| Control signing and transaction submission | [`TxDataBuilder`](src/txs/TxDataBuilder.ts) and [`TxWriter`](src/txs/TxWriter.ts) |
| Build a persistent event history | [`EventsIndexer`](src/indexer/EventsIndexer.ts) |
| Automate deployments and upgrades | [`Deployments`](src/contracts/deploy/Deployments.ts) |
| Inspect storage or bytecode | [`SlotsParser`](src/solidity/SlotsParser.ts), [`SlotsStorage`](src/solidity/SlotsStorage.ts), and [`EvmBytecode`](src/evm/EvmBytecode.ts) |

## Installation

Install the package from npm:

```bash
npm i dequanto
```

The package ships with:

- CommonJS files under `node_modules/dequanto/lib/cjs`
- ESM files under `node_modules/dequanto/lib/esm`
- TypeScript declarations under `node_modules/dequanto/lib/types`
- TypeScript sources under `node_modules/dequanto/src`

Import modules by their package subpath, such as `dequanto/clients/Web3ClientFactory`. Package exports resolve these imports to the ESM or CommonJS build.

## Quick start: read a token balance

This Node.js example uses the included ERC-20 wrapper with an Ethereum mainnet RPC endpoint. Set `ETH_RPC_URL` to your provider's URL and run the code in a TypeScript project configured for ES modules.

```typescript
import { Web3ClientFactory } from 'dequanto/clients/Web3ClientFactory';
import { ERC20 } from 'dequanto/prebuilt/openzeppelin/ERC20';

const rpcUrl = process.env.ETH_RPC_URL;
if (!rpcUrl) {
    throw new Error('Set ETH_RPC_URL to an Ethereum mainnet RPC URL');
}

const client = await Web3ClientFactory.getAsync('eth', {
    endpoints: [{ url: rpcUrl }]
});

const token = new ERC20('0xC02aaA39b223FE8D0A0e5C4F27eAD9083C756Cc2', client);
const balance = await token.balanceOf('0x0000000000000000000000000000000000000001');

console.log(balance); // bigint, in the token's smallest unit
```

For your own contracts, generate a client with 0xweb or the library's [`Generator`](src/gen/Generator.ts). Generated clients follow the same pattern: construct a class with the deployed address and client, then call its typed methods.

## Configuration

`dequanto` includes defaults for several EVM networks and Safe infrastructure. Supply your own RPC endpoints and any API keys required by the services you use.

In Node.js, project settings can live in `dequanto.yml`, `configs/dequanto.yml`, or the `dequanto` property of `package.json`. You can also load configuration programmatically with [`Config.fetch`](src/config/Config.ts) and pass endpoint overrides when creating a client, as shown above.

Chain support is configurable. Features such as historical state reads, subscriptions, debug traces, explorer queries, and specialized transaction flows depend on the capabilities of the selected node or service.

## Development

Useful repository commands:

```bash
npm run typecheck
npm run build
npm test
```

The main validation command for TypeScript changes is:

```bash
npm run typecheck -- --pretty false
```

## Documentation

- [dequanto documentation](https://docs.0xweb.org/dequanto)
- [0xweb CLI and contract package manager](https://github.com/0xweb-org/0xweb)
- [Tests and usage examples](test)

### AI coding skill

The repository includes a portable [dequanto skill](skills/dequanto/) for AI coding assistants. It provides task-specific guidance, API references, and examples for contract integration, transactions, event indexing, deployments, storage inspection, and other library workflows.

See the [installation guide](skills/README.md) to add the skill to your assistant, or browse the [task index](skills/dequanto/INDEX.md) for relevant references and examples. The skill supplies development guidance; install the `dequanto` npm package separately for your application.

## License

Copyright (c) 2026 0xweb.org
