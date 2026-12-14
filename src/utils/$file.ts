import { File } from 'atma-io';
import { $promise } from './$promise';

export namespace $file {
    /** Polls JSON until the filter returns a non-null result. Retries missing or incomplete files. */
    export async function waitForObject<T = any, TResult = T>(
        path: string,
        filter: (x: T) => TResult | null | undefined | Promise<TResult | null | undefined>,
        options?: Parameters<typeof $promise.waitForObject>[1],
    ): Promise<TResult> {
        return await $promise.waitForObject<TResult>(async () => {
            let value: T;
            try {
                if (!await File.existsAsync(path)) return [null];
                const text = await File.readAsync<string>(path, { cached: false, skipHooks: true, encoding: 'utf8' });
                value = JSON.parse(text) as T;
            } catch (error) {
                // A handler may be between truncating and completing a JSON write.
                if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') {
                    return [error];
                }
                return [null];
            }
            // Filter errors must reject, including SyntaxError from handler code.
            return [null, await filter(value)];
        }, { intervalMs: 250, ...options });
    }
}
