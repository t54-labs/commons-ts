# ADR 0042: Versioned local audit attribution

## Status

Accepted on 2026-08-09.

## Context

The Python 0.4 local audit hash binds the event type, payload, timestamp, and
predecessor. It does not bind `actor_agent_id`, `task_id`, or `resource_id`.
Changing the existing `event_hash` algorithm would make a shared local database
unreadable by the frozen Python compatibility line.

Commons therefore needs stronger TypeScript audit evidence without changing the
Python table, columns, or legacy hash values.

## Decision

1. Preserve every Python-compatible `audit_events.prev_hash` and
   `audit_events.event_hash` byte-for-byte.
2. Add the TypeScript-private `audit_event_attributions` table. Its chain binds
   event id, type, actor, task, resource, raw payload JSON, both legacy hashes,
   timestamp, and the prior attribution hash.
3. Store a versioned marker and exact head in `schema_meta`. The first
   TypeScript open may backfill a database with no attribution evidence. Once
   any evidence exists, a missing marker, head, committed row, matching audit
   event, or hash is corruption and startup fails closed.
4. Extend the chain over a compatible Python-created tail on the next
   TypeScript open. This preserves mixed-runtime operation without claiming
   that attribution was protected before TypeScript first observed that tail.
5. Insert TypeScript audit rows, attribution rows, the attribution head, and
   the outbox row in the same SQLite transaction.
6. Keep public audit verification compatible: legacy payload/hash failures are
   reported once, while an actor/task/resource-only mutation reports an
   attribution hash failure.
7. Treat this table and metadata as a TypeScript extension. Python may ignore
   and preserve them; no Python runtime or production migration is required.

## Consequences

- Offline attribution mutation after TypeScript observation is detected even
  though the legacy Python hash still validates.
- A Python-created tail becomes attribution-protected at the next TypeScript
  open, not at its original write instant. Cryptographic signing is a separate
  future capability.
- An attacker with unrestricted same-user access who deletes every extension
  table and rewrites the extension version remains outside SQLite-only tamper
  evidence. File ownership, private directories, backup generations, and host
  isolation remain necessary boundaries.

## Evidence

`local-audit.test.ts` mutates actor, task, and resource fields while preserving
the legacy hash, verifies the attribution failure, and proves the next open
fails closed. It also removes marker/head metadata to exercise downgrade
rejection and appends a valid Python-style tail to prove compatible extension.

The M10 migration fault matrix injects a failure at every table, event, head,
and marker write, restores through the production generation backup protocol,
and proves rollback plus successful retry.
