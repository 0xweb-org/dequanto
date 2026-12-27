// node --expose-gc node_modules/atma/index.js test benchmarks/WethAbi.spec.ts --config='settings.base=./' --TEST
import { UTest } from 'atma-utest';
import { Directory, File } from 'atma-io';
import { Session, Profiler } from 'inspector';
import { $abi } from 'dequanto/abi/$abi';
import { EventAbiIndex } from 'dequanto/indexer/EventAbiIndex';
import type { TEth } from 'dequanto/models/TEth';
import { WETH } from 'dequanto/prebuilt/weth/WETH/WETH';
import type { TAbiItem } from 'dequanto/types/TAbi';
import type { ITxLogItem } from 'dequanto/txs/receipt/ITxLogItem';

class OfflineWeth extends WETH {
    parse = this.$createLogDecoder(this.abi);
}

const contract = new OfflineWeth(undefined, null, null);
const index = new EventAbiIndex(contract.abi);
const directory = process.env.WETH_DIRECTORY ?? 'file:///K:/logs/dequanto-weth-26506594-26721717/';
const partitions = 100;
const perFile = 500;

type Sample = { log: TEth.Log, abi: TAbiItem, params: ITxLogItem['params'] };
type Operation = (sample: Sample) => number;

// These four events contain only indexed addresses and a single uint256 data word.
// Reconstruct the ABI inputs without inventing blockHash or transactionIndex.
function reconstruct(row: ITxLogItem): Sample {
    const abi = index.byTopic.get(row.topic0);
    if (!abi || abi.name !== row.event) {
        throw new Error('Unrecognized WETH event at ' + row.id);
    }
    const topics = [row.topic0];
    for (const input of abi.inputs) {
        if (input.indexed && input.type === 'address') {
            topics.push($abi.encode('address', row.params[input.name]));
        } else if (input.name !== 'wad' || input.type !== 'uint256' || input.indexed) {
            throw new Error('Unexpected WETH layout');
        }
    }
    const log = {
        topics, data: $abi.encode('uint256', BigInt(row.params.wad)),
        address: row.address, transactionHash: row.transactionHash,
        blockNumber: Math.floor(row.id / 100_000), logIndex: row.id % 100_000,
    } as TEth.Log;
    return { log, abi, params: row.params };
}

async function load() {
    const files = await Directory.readFilesAsync(directory + 'eth/' + contract.address + '/', '*.json');
    const groups = files.filter(x => /^\d+-\d+\.json$/.test(x.uri.file))
        .sort((a, b) => parseInt(a.uri.file) - parseInt(b.uri.file));
    if (groups.length < partitions) {
        throw new Error('Expected at least ' + partitions + ' WETH partitions');
    }
    const samples: Sample[] = [];
    for (let i = 0; i < partitions; i++) {
        const file = groups[Math.round(i * (groups.length - 1) / (partitions - 1))];
        const rows = await File.readAsync<ITxLogItem[]>(file.uri.toString(), { cached: false });
        const count = Math.min(rows.length, perFile);
        for (let j = 0; j < count; j++) {
            samples.push(reconstruct(rows[Math.floor(j * rows.length / count)]));
        }
    }
    return samples;
}

function verify(samples: Sample[]) {
    const counts: Record<string, number> = {};
    for (const { log, abi, params } of samples) {
        const parsed = contract.parse(log);
        if (parsed.event !== abi.name || parsed.topic0 !== log.topics[0]
            || abi.inputs.some(x => String(parsed.params[x.name]) !== String(params[x.name]))) {
            throw new Error('Round-trip mismatch at ' + parsed.id);
        }
        counts[parsed.event] = (counts[parsed.event] ?? 0) + 1;
    }
    console.log('Verified', samples.length, JSON.stringify(counts));
    eq_(Object.keys(counts).length, 4);
}

const operations: Record<string, Operation> = {
    wildcard: ({ log }) => contract.parse(log).arguments.length,
    findAndValidate: ({ log }) => $abi.findAbiForLog(log, contract.abi).inputs.length,
    selectors: ({ log }) => contract.abi.filter(x => x.type === 'event' && !x.anonymous
        && $abi.getSelectorFromAbi(x) === log.topics[0]).length,
    knownAbi: ({ log, abi }) => $abi.decodeLog(log, abi).arguments.length,
    indexedLookupAndDecode: ({ log }) => $abi.decodeLog(log, index.byTopic.get(log.topics[0])).arguments.length,
};

function measure(samples: Sample[], run: Operation) {
    global.gc?.();
    let checksum = 0;
    const start = performance.now();
    for (const sample of samples) {
        checksum += run(sample);
    }
    const ms = performance.now() - start;
    if (checksum < samples.length) {
        throw new Error('Missing decoded events');
    }
    return ms;
}

// Profile a separate pass so collecting CPU samples does not affect wall-clock timings.
async function profile(samples: Sample[]) {
    const session = new Session();
    session.connect();
    try {
        session.post('Profiler.enable');
        session.post('Profiler.start');
        measure(samples, operations.wildcard);
        const data = await new Promise<Profiler.Profile>((resolve, reject) => {
            session.post('Profiler.stop', (error, result) => {
                if (error) {
                    reject(error);
                    return;
                }
                resolve(result.profile);
            });
        });
        const nodes = new Map(data.nodes.map(node => [node.id, node]));
        const totals: Record<string, number> = {};
        function visit(id: number, phase: string) {
            const node = nodes.get(id);
            const name = node.callFrame.functionName;
            if (name === 'findAbiForLog') {
                phase = 'lookup';
            } else if (name === 'getSelectorFromAbi') {
                phase = 'selectors';
            } else if (name === 'decodeLogArguments') {
                phase = phase === 'lookup' ? 'candidateValidation' : 'finalDecode';
            } else if (name === '(garbage collector)') {
                phase = 'gc';
            }
            totals[phase] = (totals[phase] ?? 0) + (node.hitCount ?? 0);
            for (const child of node.children ?? []) {
                visit(child, phase);
            }
        }
        visit(data.nodes[0].id, 'other');
        console.log('CPU samples', JSON.stringify(totals));
    } finally {
        session.disconnect();
    }
}

UTest.create({
    $config: { timeout: 600_000 },
    async 'profile wildcard WETH decoding offline'() {
        const samples = await load();
        verify(samples);
        for (const [name, run] of Object.entries(operations)) {
            measure(samples.slice(0, 1_000), run);
            const times = Array.from({ length: 3 }, () => measure(samples, run));
            const median = times.slice().sort((a, b) => a - b)[1];
            console.log(name, JSON.stringify({
                ms: times.map(Math.round),
                usPerLog: +(median * 1_000 / samples.length).toFixed(2),
                logsPerSecond: Math.round(samples.length * 1_000 / median),
            }));
        }
        await profile(samples);
    }
});
