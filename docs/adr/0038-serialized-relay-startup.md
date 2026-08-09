# ADR 0038: Serialized Relay startup

## Status

Accepted on 2026-08-09.

## Context

Relay startup opens SQLite, negotiates WAL mode, applies compatibility
migrations, repairs legacy rows, and initializes TypeScript metadata. The
schema mutation itself uses `BEGIN IMMEDIATE`, but WAL negotiation occurs before
that transaction.

When many processes open one fresh Relay database simultaneously, SQLite can
return `SQLITE_BUSY` from `PRAGMA journal_mode = WAL` before any process reaches
the migration transaction. The database remains valid and a retry normally
succeeds, but a production startup path and its test gate must not depend on
scheduler timing.

## Decision

1. Create a separate private startup-mutex SQLite database next to the Relay
   database.
2. Serialize the complete WAL negotiation, foreign-key setup, migration,
   compatibility repair, event-stream identity initialization, audit-chain
   backfill, and permission-hardening sequence inside one startup-mutex
   `BEGIN IMMEDIATE` transaction.
3. Set the target connection's 30-second busy timeout before WAL negotiation.
4. Retain the target Relay database's own `BEGIN IMMEDIATE` migration
   transaction. The startup mutex controls cross-process ordering; the target
   transaction remains the atomic schema and data rollback boundary.
5. Validate the mutex parent, ownership, file type, link count, and private
   permissions through the existing no-follow file-lock mutex protocol.
6. Keep the mutex database outside the Relay schema and protocol. It stores no
   Relay row, credential, message, Agent, Project, task, lease, or audit data.

## Consequences

- Concurrent first opens wait for one complete startup instead of racing at
  WAL negotiation.
- Every later open briefly takes the startup mutex. Normal request processing
  does not use it and retains the existing Relay transaction model.
- A process crash releases the SQLite mutex through operating-system file-lock
  cleanup; the next opener retries the complete idempotent startup sequence.
- Relay database and HTTP compatibility remain unchanged. Operators should
  retain the small `*.startup-mutex.db` file with local runtime state, but it is
  not part of Relay backup or restore correctness.

## Evidence

`relay-store.test.ts` now runs eight fresh-database cycles. In each cycle, 12
real Worker processes cross one barrier and open the shipping Relay store at
the same instant. All 96 opens must complete, every migration marker must exist
exactly once, the Relay must pass `PRAGMA integrity_check`, and the startup
mutex must remain private. The complete core suite runs the stress alongside
other test files to retain the scheduler pressure that exposed the original
failure.
