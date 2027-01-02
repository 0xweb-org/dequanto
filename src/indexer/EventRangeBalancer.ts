import type { WClient } from 'dequanto/clients/ClientPool';
import type { TLogRangeLimits } from 'dequanto/clients/Web3Client';

export type EventRangeLimits = WClient['blockRangeLimits'] & {
    /** First adaptive page, in blocks. Defaults to 1_000. Explicit blocks disables adaptation. */
    initialBlocks?: number
    /** Upper bound for adaptive requests, before applying provider limits. */
    maxBlocks?: number
    /** Desired events per page. Defaults to 5_000. This is a soft target. */
    targetResults?: number
}

/** One estimate per topic selection within a single indexer query. */
export class EventRangeBalancer {
    private pages = new Map<string, TLogRangeLimits>();

    constructor(private limits: EventRangeLimits = {}) {
        const keys = limits.blocks != null
            ? ['blocks'] as const
            : ['initialBlocks', 'maxBlocks', 'targetResults'] as const;
        for (const key of keys) {
            const value = limits[key];
            if (value != null && (!Number.isSafeInteger(value) || value < 1)) {
                throw new Error(`blockRangeLimits.${key} must be a positive integer`);
            }
        }
    }

    forTopics(topics: string[]): TLogRangeLimits {
        const { blocks, results, initialBlocks = 1_000, maxBlocks = Infinity, targetResults = 5_000 } = this.limits;
        if (blocks != null) {
            return { blocks, results };
        }
        const key = topics.join(',');
        if (!this.pages.has(key)) {
            let size = Math.min(initialBlocks, maxBlocks);
            let density: number;
            this.pages.set(key, {
                results,
                nextBlockRange(previous) {
                    if (previous != null) {
                        const observed = previous.results / previous.blocks;
                        density = density == null ? observed : (density + observed) / 2;
                        // Skip the 10_000-block probe if a 50_000-block page fits the target.
                        // Keep tenfold growth for smaller probes and subsequent large pages.
                        const sparsePage = 50_000;
                        const growthLimit = previous.blocks >= 1_000 && density * sparsePage <= targetResults
                            ? Math.max(previous.blocks * 10, sparsePage)
                            : previous.blocks * 10;
                        const estimate = previous.results === 0 ? growthLimit : Math.floor(targetResults / density);
                        size = Math.max(1, Math.min(estimate, growthLimit, maxBlocks, Number.MAX_SAFE_INTEGER));
                    }
                    return size;
                }
            });
        }
        return this.pages.get(key);
    }
}
