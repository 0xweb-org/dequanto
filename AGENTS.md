# Repository conventions

The user has deep knowledge of TypeScript, Solidity, and Node.js. English is not their native language; documentation and grammar help may be requested.

## Reuse existing utilities

Before adding a helper, check `src/utils` for an existing equivalent. This applies to tests as well as production code.

- Delays: `$promise.wait(ms)` from `dequanto/utils/$promise`.
- Polling: `$promise.waitForObject(...)`.
- Waiting for JSON file content: `$file.waitForObject(...)`.
- File I/O: use `File` from `atma-io`. For `.json` files, pass objects directly to `File.writeAsync` and read parsed data with `File.readAsync`; the library handles serialization and deserialization. Use `{ cached: false }` when reading external changes.
- Paths: `atma-io` supports relative URLs; do not resolve absolute paths unnecessarily. File writes create parent directories, so do not ensure directories beforehand.
- Directory operation - read files, ensure or remove: use `Directory` from `atma-io`.

Do not introduce local equivalents when these utilities fit. Keep detailed API behavior in source JSDoc. Bypass JSON hooks only when raw text is required, such as a test that intentionally writes incomplete JSON.


Always use braces for control-flow statements, including single-statement
bodies. Put the body on a new line; never write single-line if statements.
