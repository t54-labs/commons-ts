# ADR 0031: Generation-bound Relay event cursors

## Status

Accepted on 2026-08-09.

## Context

A numeric `Last-Event-ID` is sufficient for an uninterrupted append-only Relay
database. It is not sufficient after an operator restores an older backup. The
restored database can reuse event IDs that a subscriber has already accepted.
If the replacement history later reaches the subscriber's old numeric cursor,
the client can silently skip the divergent events even though the Relay,
cursor file, and SQLite journal are each internally valid.

Comparing only the latest event ID does not close this failure mode. A restored
Relay can produce enough new events to pass the previous high-water mark before
the subscriber reconnects. A persistent random database identifier alone is
also insufficient because a backup contains the same identifier.

## Decision

1. Give every Relay database a stable `stream_id` stored in `relay_meta`.
2. Bind every TypeScript Relay audit event to a global SHA-256 hash chain. The
   hash commits the previous hash, event type, timestamp, Project, actor,
   resource, and exact canonical payload JSON.
3. Store per-event hashes and the incremental chain head in namespaced
   `relay_meta` keys. Do not add columns or tables to the Python 0.4 Relay
   schema. A TypeScript Relay can therefore open a Python database, and a
   Python Relay can continue to ignore the TypeScript metadata.
4. Incrementally hash any audit tail appended by a compatible external process
   before the next TypeScript write. Existing hashed history is never silently
   replaced.
5. On every TypeScript Relay startup, recompute the complete audit chain from
   genesis and compare every persisted per-event hash and the stored head.
   Reject missing committed hashes, orphan hashes, malformed hash metadata,
   historical mutation, and historical deletion before serving requests.
6. Persist cursor configuration version 2 with `event_id`, `stream_id`, and
   `event_hash`. Version 1 numeric cursors load as explicitly unbound legacy
   cursors.
7. Add authenticated `GET /v1/events/checkpoint`. A capable client submits its
   cursor binding before reconciliation. The Relay verifies both the stream
   identity and the exact hash at the Project cursor.
8. Submit the same binding on the SSE request to close the preflight-to-stream
   race. The Relay returns `event_stream_reset_required` with the current
   descriptor when the stream changed, the event disappeared, or the history
   diverged.
9. Reset in this order while holding the subscription mutation lock:

   ```text
   delete stale event journal and snapshot
   -> reset the cursor to event zero on the current stream
   -> reconcile authoritative Relay state
   -> replay the current event history
   ```

   Preserve the enabled subscription target and Agent binding.
10. Treat a missing cursor file as an unbound subscription. Initialize the
   binding through the same reset order so a surviving stale snapshot cannot
   retain an unrelated high-water mark.
11. Preserve mixed-version operation. A server accepts an unbound numeric SSE
    request from legacy clients. A new client treats a 404 checkpoint endpoint
    as a legacy Relay and keeps the numeric cursor behavior. Generation-bound
    recovery is guaranteed only when both client and Relay implement this ADR.

## Consequences

- Restoring an older backup cannot silently strand a subscriber beyond the new
  history, even when event IDs have already caught up.
- Reset is idempotent across process crashes. If the process stops after the
  SQLite reset but before the cursor reset, the next checkpoint request repeats
  the same safe reset.
- Relay startup is O(n) in retained audit history because it verifies the full
  chain before serving. Normal TypeScript writes remain incremental and update
  the chain head in the same SQLite transaction as the audit event.
- The hashes are lineage and corruption evidence inside the trusted-team Relay
  boundary. They are not Agent signatures and do not authenticate message
  authors independently of the Relay.
- Legacy Python clients remain compatible but do not gain restore-divergence
  detection until upgraded.

## Evidence

`inbox-stream-durability.test.ts` takes a real SQLite backup at event 2,
accepts one event 3, restores the backup, creates a different event 3, and
proves that the client clears stale state before its first reconciliation. It
then replays exactly events 1-3 from the replacement history while preserving
the subscription target.

`relay-sse.test.ts`, `event-subscriber.test.ts`, `event-cursor-store.test.ts`,
and `remote-subscription-store.test.ts` cover checkpoint validation, legacy
cursor migration, reset ordering, conflicting hashes, target preservation, and
the unbound compatibility path. The real runtime recovery matrix retains stale
cursor replay and Python-compatible fallback coverage.

`relay-store.test.ts` also seeds an unhashed compatible history and proves the
TypeScript Relay can backfill it, then independently mutates and deletes middle
events while the Relay is stopped and proves both histories are rejected on
the next startup.
