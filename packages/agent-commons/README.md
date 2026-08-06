# agent-commons

This workspace is the only publishable runtime package in Commons TypeScript.
It owns the CLI, Relay, storage, and implemented coordination slices, and will
also contain the completed daemon, local coordination engine, runtime adapters,
built-in E2E runner, and canonical Skill before general availability.

## Deep modules

| Module | Owns | Must not own |
| --- | --- | --- |
| `contracts` | Wire schemas, protocol/capability versions, stable errors | I/O, framework request objects |
| `core` | Coordination decisions and application workflows | HTTP, CLI rendering, SQLite syntax |
| `config` | Paths, identity/scope config, permissions, environment | Coordination policy |
| `storage` | SQLite/filesystem adapters, migrations, transactions, backup | HTTP and human output |
| `client` | Relay HTTP/SSE transport, cursor, retries, reconciliation | Coordination policy |
| `relay` | Auth, HTTP/SSE lifecycle, Console read transport | Domain rules and raw migration logic |
| `cli` | Argv, process output, wrappers, daemon control, installer | Duplicated core or protocol behavior |
| `runtime-adapters` | Codex, Claude Code, and Cline lifecycle translation | Relay protocol reimplementation |
| `test-runner` | Built-in E2E/runtime commands and process fixtures | Production-only hidden behavior |

Each module exposes one small interface through its `index.ts`. Callers and
tests import only that interface, never an implementation file. A new public
package export requires an ADR.

## Versioning

The TypeScript rewrite uses prerelease versions until compatibility, packaging,
runtime, and real Relay E2E gates pass. The version does not claim parity with
the Python `0.4.x` line before the compatibility report closes.
