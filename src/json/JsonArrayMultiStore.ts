/**
 * Store data across multiple files for cases, that could contain thousands of entries
 */

import { IArrayStoreOptions, JsonArrayStore } from './JsonArrayStore';
import { Directory } from 'atma-io';
import { JsonStoreFs } from './JsonStoreFs';
import alot from 'alot';
import type { Alot } from 'alot/alot';
import { $require } from 'dequanto/utils/$require';

export interface IStorageStreamOptions {
    /** Maximum entries per yield. Defaults to a whole file. */
    batchSize?: number
    /** Maximum files pending or ready for consumption. Defaults to three. */
    concurrency?: number
}

type GroupFilter = { groupKey?: { from?: number, to?: number } };
type Group = { range: { start: number, end: number } };
type StoreEntry<T> = {
    store: JsonArrayStore<T>
    writers: number
    retained: boolean
};

export interface IMultiStoreOptions<T> extends IArrayStoreOptions<T> {
    groupKey: (x: T) => number
    groupSize: number
    /** Order each file before splitting it into batches. */
    compare?: (a: T, b: T) => number
}

export class JsonArrayMultiStore<T> {

    private stores = new Map<string, StoreEntry<T>>();
    private partitionSize: Promise<number>;

    constructor (public options: IMultiStoreOptions<T>) {
        $require.Function(this.options.groupKey, `Expect a method to get the group key for an entry`);
        $require.True(Number.isSafeInteger(options.groupSize) && options.groupSize > 0, 'Expected a positive integer groupSize');
        $require.True(this.options.path.endsWith('/'), `${this.options.path} must end with a slash, as it will be used as a folder`);
    }

    async query(filter?: {
        groupKey?: {
            from?: number
            to?: number
        }
    }): Promise<Alot<T>> {
        let arr = await this.fetch(filter);
        return alot(arr);
    }

    async fetch(filter?: GroupFilter): Promise<T[]> {
        const groups = await this.getGroupedFiles(filter);
        const stores = groups.map(x => this.getStore(this.groupKey(x)));
        const items = await alot(stores).mapManyAsync(x => x.getAll()).toArrayAsync();
        return filter?.groupKey == null ? items : this.filterItems(items, filter);
    }

    /** At most one window of reads is outstanding, even if the consumer pauses. */
    async *fetchStream(filter?: GroupFilter, options: IStorageStreamOptions = {}): AsyncGenerator<T[]> {
        const { concurrency = 3, batchSize } = options;
        if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
            throw new Error('concurrency must be a positive integer');
        }
        if (batchSize != null && (!Number.isSafeInteger(batchSize) || batchSize < 1)) {
            throw new Error('batchSize must be a positive integer');
        }
        const groups = await this.getGroupedFiles(filter);
        const pending: Promise<{ items: T[] } | { error: unknown }>[] = [];
        let next = 0;
        while (next < groups.length || pending.length > 0) {
            while (next < groups.length && pending.length < concurrency) {
                // Capture errors immediately, including when a consumer abandons a prefetched file.
                pending.push(this.readGroup(groups[next++], filter).then(items => ({ items }), error => ({ error })));
            }
            const result = await pending.shift();
            if ('error' in result) {
                throw result.error;
            }
            const items = result.items;
            if (items.length === 0) {
                continue;
            }
            if (batchSize == null || items.length <= batchSize) {
                yield items;
            } else {
                for (let i = 0; i < items.length; i += batchSize) {
                    yield items.slice(i, i + batchSize);
                }
            }
        }
    }

    private async readGroup(group: Group, filter?: GroupFilter) {
        const key = this.groupKey(group);
        const { path, Type, map, compare, transport } = this.options;
        const active = this.stores.get(key)?.store;
        const rows = active != null
            ? await active.getAll()
            : await new JsonStoreFs<T[]>(path + key + '.json', Type, map as any, false, [], undefined, transport).readSnapshot();
        const items = this.filterItems(rows, filter);
        if (compare != null) {
            items.sort(compare);
        }
        return items;
    }

    private filterItems(items: T[], filter?: GroupFilter) {
        const { from = -Infinity, to = Infinity } = filter?.groupKey ?? {};
        return items.filter(item => {
            const value = this.options.groupKey(item);
            return from <= value && value < to;
        });
    }

    async migrate (store: { getAll(): Promise<T[]> }) {
        let arr = await store.getAll();
        await this.upsertMany(arr);
    }

    private async getGroupedFiles(filter?: GroupFilter): Promise<Group[]> {
        const { from = -Infinity, to = Infinity } = filter?.groupKey ?? {};
        const files = await Directory.existsAsync(this.options.path)
            ? await Directory.readFilesAsync(this.options.path, '*.json')
            : [];
        const names = new Set(files.map(x => x.uri.file));
        for (const [key, entry] of this.stores) {
            if (entry.writers > 0) {
                names.add(key + '.json');
            }
        }
        const groups: Group[] = [];
        for (const name of names) {
            const range = this.parseRangeFilename(name);
            if (range != null && range.end > from && range.start < to) {
                groups.push({ range });
            }
        }
        return groups.sort((a, b) => a.range.start - b.range.start);
    }

    /** Infer the original width before the first write, even if the first file starts at zero. */
    private async detectPartitionSize() {
        const groups = await this.getGroupedFiles();
        if (groups.length === 0) {
            return this.options.groupSize;
        }
        const { start, end } = groups[0].range;
        const width = end - start;
        if (width <= 0 || groups.some(({ range }) => range.end - range.start !== width || range.start % width !== 0)) {
            throw new Error('Inconsistent partition sizes in ' + this.options.path);
        }
        return width;
    }

    private groupKey({ range }: Group) {
        return range.start + '-' + range.end;
    }

    private getEntry(key: string) {
        let entry = this.stores.get(key);
        if (entry == null) {
            const path = this.options.path + key + '.json';
            const store = new JsonArrayStore<T>({ ...this.options, path });
            entry = { store, writers: 0, retained: this.options.watchFs === true };
            this.stores.set(key, entry);
        }
        return entry;
    }

    private getStore(key: string) {
        // Eager reads expose live rows. Only release stores opened solely for writes.
        const entry = this.getEntry(key);
        entry.retained = true;
        return entry.store;
    }

    async getSingle (groupKey: number, key: string | number) {
        let groups = await this.getGroupedFiles();
        let group = groups.find(x => groupKey >= x.range?.start && groupKey < x.range?.end);
        if (group == null) {
            return null;
        }
        let store = this.getStore(`${group.range.start}-${group.range.end}`);
        return store.getSingle(key);
    }

    async getLatest (groupValue?: number) {
        let groups = await this.getGroupedFiles();
        if (groupValue == null) {
            groupValue = alot(groups)
                .sortBy(x => x.range.start, 'desc')
                .first()
                ?.range
                .end;
        }
        if (groupValue == null) {
            return null;
        }

        let before = alot(groups)
            .filter(x => x.range?.start <= groupValue)
            .sortBy(x => x.range.start, 'desc')
            .toArray();
        for (let group of before) {
            let store = this.getStore(`${group.range.start}-${group.range.end}`);
            let arr = await store.getAll();
            let latest = alot(arr)
                .map(item => {
                    return {
                        key: this.options.groupKey(item),
                        item: item
                    };
                })
                .filter(x => x.key <= groupValue)
                .sortBy(x => x.key, 'desc')
                .first();

            if (latest) {
                return latest.item;
            }
        }
        return null;
    }

    async removeMany(arr: Partial<T>[]): Promise<void> {
        await this.writeGroups(arr, (store, rows) => store.removeMany(rows.map(x => this.options.key(x))));
    }

    async upsertMany(arr: Partial<T>[]): Promise<T[]> {
        await this.writeGroups(arr, (store, rows) => store.upsertMany(rows));
        return arr as T[];
    }

    private async writeGroups(arr: Partial<T>[], write: (store: JsonArrayStore<T>, rows: Partial<T>[]) => Promise<unknown>) {
        const size = await (this.partitionSize ??= this.detectPartitionSize());
        const groups = alot(arr).groupBy(x => this.createRangeFilename(x, size)).toArray();
        for (const { key, values } of groups) {
            const entry = this.getEntry(key);
            entry.writers++;
            try {
                await write(entry.store, values);
            } finally {
                entry.writers--;
                if (entry.writers === 0 && !entry.retained) {
                    this.stores.delete(key);
                }
            }
        }
    }

    private parseRangeFilename (filename: string) {
        let match = /^(?<start>\d+)\-(?<end>\d+)\.json$/.exec(filename);
        if (match == null) {
            return null;
        }
        return {
            start: Number(match.groups.start),
            end: Number(match.groups.end),
        };
    }

    private createRangeFilename (entry: Partial<T>, groupSize: number) {
        let key = this.options.groupKey(entry as T);
        let start = key - key % groupSize;
        // "end" block is excluded (Exclusive Upper Bound)
        let end = start + groupSize;
        return `${start}-${end}`;
    }
}
