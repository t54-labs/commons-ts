# ADR 0010: Restart-safe local outbox reconciliation

- Status: Accepted
- Date: 2026-08-06

## Context

The Python 0.4 local coordinator inserts one `event_outbox` row in the same
SQLite transaction as every audit event. It then writes the corresponding
filesystem Board files after the transaction commits. The outbox rows are not
consumed or marked delivered.

This leaves a real crash window: SQLite may contain a committed Agent, task,
message, lease, or audit event while the Board still reflects older state. A
blind replay is also unsafe because `audit/events.jsonl` is append-only and can
duplicate an event when a process crashes after the append but before recording
delivery.

M5.9 requires restart-safe delivery, a durable cursor, reconciliation, and local
watch behavior without adding a Relay or background cloud dependency.

## Decision

1. SQLite remains authoritative. Filesystem Board files are derived read models,
   never the source of truth.
2. Every audit event and its `event_outbox` row remain in the same transaction.
   No schema change is required, so Python 0.4 can reopen a database touched by
   TypeScript.
3. Reconciliation first materializes elapsed lease transitions, then reads one
   consistent SQLite snapshot inside `BEGIN IMMEDIATE`. The transaction remains
   open through Board materialization and the delivery mark, so another writer
   or reconciler cannot commit a newer snapshot underneath an older one. The
   snapshot contains all Board entities, the complete audit chain, status, the
   latest event ID, and the number of pending outbox rows.
4. The Board synchronizer atomically replaces entity files, inbox files, the
   complete deterministic `audit/events.jsonl`, and finally `status.json`.
   Files no longer present in the SQLite snapshot are removed. Replacing the
   audit log makes retry after an ambiguous crash idempotent.
5. Only after every Board write succeeds may TypeScript set `delivered_at` for
   undelivered outbox rows at or below the snapshot event ID.
6. Events committed by another process after the snapshot retain a null
   `delivered_at`. Reconciliation never advances through those later events.
7. An explicit Board sync always performs a full reconciliation, even when no
   outbox row is pending. This repairs deleted or partially written read-model
   files.
8. Local watch reads the SQLite outbox cursor, not filesystem timestamps. It
   emits a startup snapshot, reconciles immediately for a new or pending event,
   performs a periodic full reconciliation to repair silent Board damage, and
   stops through `AbortSignal` without losing the persisted cursor.
9. Watch is a notification and read-model repair loop. It is not a durable
   message transport and it does not replace inbox, audit, or lease queries.
10. This milestone provides the application API. Top-level `status`, `watch`,
    Board, and daemon process UX remains owned by Milestone 6.

## Failure behavior

| Failure point | Durable state | Recovery |
| --- | --- | --- |
| Before SQLite commit | No event or outbox row | Retry the original operation |
| After commit, before Board sync | Pending outbox row | Reconcile from SQLite |
| During entity or audit write | Pending outbox row; Board may be partial | Full deterministic reconciliation |
| After Board sync, before delivery mark | Pending row with a complete Board | Idempotent reconciliation, then mark |
| Concurrent event after snapshot | Later row remains pending | Next reconciliation advances to it |
| Process restart or machine resume | Cursor and pending state remain in SQLite | Startup reconciliation before watch delivery |

## Consequences

- Local mutations with a configured Board now pay for a complete read-model
  reconciliation while holding the local SQLite write lock. This favors
  correctness during compatibility work; M4.13 and M10.7 retain authority to
  introduce an indexed incremental optimization or a dedicated Board lock if
  production-shaped benchmarks require one.
- A malformed payload or any audit-chain mismatch blocks Board synchronization
  and leaves the outbox pending with an actionable error. The audit chain must
  be repaired or restored before delivery can be acknowledged.
- Python 0.4 ignores `delivered_at`, while TypeScript can consume both Python-
  and TypeScript-created pending rows. Mixed-runtime rollback remains possible.

## Verification

- Board snapshot replay is byte-stable and does not duplicate audit lines.
- A simulated Board write failure leaves the committed outbox row pending.
- A new coordinator instance repairs the Board and marks only the snapshotted
  cursor delivered.
- A concurrent writer remains pending until the next reconciliation.
- A competing SQLite writer is excluded while the snapshot is being
  materialized, preventing an older reconciler from overwriting a newer Board.
- Watch observes external events, repairs a deleted status file periodically,
  and exits cleanly on abort.
- A real Python 0.4 process and TypeScript alternate writes and restarts against
  one SQLite database while Python audit verification remains valid.
