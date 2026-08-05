# ADR 0003: better-sqlite3 Behind the Storage Module

- Status: Accepted with a Relay execution-placement gate
- Date: 2026-08-05
- Roadmap: M1.3

## Context

Commons must open Python-created SQLite databases and preserve WAL, foreign
keys, busy timeout, explicit immediate transactions, atomic lease ownership,
backup, migration, and close behavior. Node 24's built-in `node:sqlite` is still
a Release Candidate. The Relay also needs predictable installation on macOS,
Linux, and the production container.

## Decision

1. Use `better-sqlite3` 13.0.3 behind the internal `storage` module.
2. Pin and explicitly approve only that package's native install script through
   npm's `allowScripts` policy.
3. Do not expose driver objects or SQL statements through the storage
   interface.
4. Local CLI operations may execute the synchronous storage adapter in-process.
5. Relay storage execution remains subject to an event-loop latency benchmark.
   If budgets fail, complete transaction-scoped coordination operations move to
   a dedicated worker; individual SQL calls are never split across RPC.
6. Keep fixture and migration tests driver-independent enough to evaluate
   stable `node:sqlite` later without changing the core interface.

## Evidence

The accepted spike ran under Node 24.14.0 on macOS arm64 and loaded
`better-sqlite3` against SQLite 3.53.4. It proved:

- Python 0.4.0 current local and Relay schema scripts open successfully;
- WAL, foreign keys, and a 5-second busy timeout can be asserted;
- the backup API creates an integrity-checked database with preserved data;
- two independent Worker threads using separate connections and immediate
  transactions produce one lease winner and one denial;
- dependency audit reports no known high-severity vulnerability at acceptance.

The compatibility suite, Linux CI, exact tarball install, container, migration,
fault injection, and production-shaped event-loop benchmark remain release
gates rather than assumptions.

## Alternatives considered

### Node 24 `node:sqlite`

Deferred until its stability and compatibility matrix satisfy production use.

### ORM

Rejected. Commons depends on explicit deployed schemas, pragmas, migrations,
transaction modes, and fencing semantics that an ORM would not remove.

### Asynchronous SQLite wrapper

Rejected as the default because it adds callback/worker behavior without
proving safer transaction semantics. A dedicated Relay worker can be added at
the storage seam if measured event-loop impact requires it.

## Rollback

The driver is private to `storage`. Replacing it requires the same schema,
migration, transaction, backup, native install, package, and real E2E matrix.
