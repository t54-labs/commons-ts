# M10 inbox and stream durability

## Purpose

The M10.4 gate proves that Relay notifications remain an optimization over a
durable inbox and event journal when working sets exceed one server response.
It uses a real loopback Relay, the production HTTP client, real SSE parsing,
SQLite subscription storage, and the atomic cursor file implementation.

Run the gate from the repository root:

```bash
npm run test:gate:m10:durability
```

## Inbox schedule

The inbox scenario creates 625 broadcasts, reads the first capped page, then
publishes another message before continuing. It proves that:

- the Relay reports the requested 10,000-item limit, effective 200-item cap,
  continuation cursor, truncation, and incomplete window explicitly;
- cursor pagination returns the original 625-message snapshot exactly once and
  excludes the newer append;
- the production client collects all 626 current messages in four pages without
  silent truncation;
- `--before` semantics remain stable; and
- the oldest message remains retrievable by ID after it leaves the first 200
  results.

The remote reconciliation service then rebuilds and persists the complete
626-message inbox snapshot through the same HTTP client.

## Stream schedule

The stream scenario starts with 505 messages plus Agent registration events. A
transport wrapper deliberately emits every validated SSE event twice. The
subscriber must apply and persist each event once, advance its atomic cursor
once, and retain one canonical SQLite journal row per event.

After the bounded Relay stream rolls over normally, seven messages are
published during the reconnect reconciliation window. The next stream resumes
from `Last-Event-ID` and must deliver all seven without replaying an applied
event.

The test then corrupts the cursor JSON. Commons must fail closed with
`invalid_event_cursor_config` and explicit recovery guidance while leaving the
SQLite event journal untouched. After the damaged file is moved aside, replay
from event zero must rebuild the cursor, classify every journal write as an
idempotent duplicate, and finish at the same high-water mark. An invalid remote
SSE cursor must return bounded HTTP 400 JSON rather than open a stream.

The restore-divergence scenario takes a verified Relay backup at event 2,
accepts an original event 3, and persists that bound cursor and snapshot. It
then restores the backup and publishes a different event 3. The replacement
Relay has the same database stream identity and numeric high-water mark, so a
maximum-ID check alone would pass. The checkpoint hash must instead return
`event_stream_reset_required`. Before any replacement-state reconciliation,
the subscriber deletes the stale event journal and snapshot, resets its cursor
to zero, preserves its enabled Agent target, and replays only replacement
events 1-3.

Both Relay and subscription databases pass SQLite integrity checks at the end.

## Test boundary

All network traffic is loopback-only and all state uses temporary Commons
homes. The gate does not contact a configured Relay, ACK messages, launch model
hosts, or treat a bounded snapshot as the archive.

This deterministic gate covers data volume, pagination, replay, duplicate
suppression, reconnect gaps, and cursor repair. Long elapsed-time operation,
machine sleep, network partitions, Relay crashes, database contention, and
resource budgets remain part of the M10.8 soak and M10.7 performance gates.
