# ADR 0041: Serialized local database startup

## Status

Accepted on 2026-08-09.

## Context

Every Codex, Claude Code, or Cline session can open the same local Commons
database. A fresh workspace can therefore start many processes before any one
process has completed SQLite WAL negotiation, base schema creation, TypeScript
extension migrations, trigger reconciliation, and schema verification.

SQLite serializes individual transactions, but opening the database and
changing journal mode occur before those migration transactions. Relying on
scheduler timing can produce `SQLITE_BUSY` or let one process observe a
partially initialized extension surface. The Relay already serializes its full
startup sequence; local mode needs the same deterministic boundary.

## Decision

1. Acquire a separate private `<local-database>.startup-mutex.db` with
   `BEGIN IMMEDIATE` before opening the local database.
2. Hold the mutex across the descriptor-verified local database open, schema
   version reads, foreign-key and WAL pragmas, all numbered migrations,
   extension reconciliation, trigger creation, and final schema verification.
3. Keep the initialized local database connection open after releasing the
   startup mutex. Ordinary local transactions do not use the startup mutex.
4. Use the descriptor-verified SQLite path policy from ADR 0040 for both the
   local database and mutex. The mutex carries no user content.
5. Close the local connection and roll back the mutex transaction on any
   startup failure. Existing migration transactions remain the database
   content rollback boundary.

## Consequences

- Concurrent new Agent sessions deterministically observe one complete local
  schema instead of racing WAL and migration setup.
- A second small private SQLite file exists beside the local database. It is
  internal coordination state and can be recreated when no Commons process is
  starting.
- Steady-state local reads and writes retain their existing transaction and
  performance behavior.
- No local schema, CLI, Board, or Python interoperability contract changes.

## Evidence

`local-store.test.ts` releases twelve Worker processes at one barrier against a
fresh local home, repeats the cycle eight times, and requires all 96 opens to
complete. Every resulting database passes integrity, contains exactly one base
and extension schema version, has both extension triggers, and leaves a private
startup mutex. Existing migration fault injection continues to verify
statement-level rollback and recovery.
