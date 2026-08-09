# ADR 0020: Durable remote subscription state

## Status

Accepted on 2026-08-07.

## Context

The Relay event stream is a notification path. It can disconnect when the
Relay restarts, when a laptop sleeps, or when a network changes. A live SSE or
WebSocket connection cannot be the only copy of an event and cannot by itself
wake a stopped Agent runtime.

The transport subscriber already persists a `Last-Event-ID` cursor and
reconciles after startup and reconnect. It still needs a concrete application
boundary that applies an event durably before the cursor advances and that
rebuilds the Agent's current inbox, task, lease, presence, and Project view
from authoritative Relay APIs.

## Decision

1. Store remote subscription state in a dedicated private SQLite database at
   `~/.commons/state/remote-subscriptions.db`. Do not merge remote team state
   into the local filesystem Board database.
2. Scope every record by Relay name, Project, and subscriber identifier. A
   Relay event whose Project differs from the subscription is rejected.
3. Persist the exact canonical event JSON in an idempotent journal before the
   transport cursor advances. Reusing an event ID with different content is an
   integrity error.
4. After startup, reconnect, and handled events, rebuild a durable snapshot
   from Relay status, Agent discovery, the subscriber Agent's unread inbox,
   tasks, and active leases. Replace the snapshot only after every request in
   that reconciliation succeeds.
5. Inbox reconciliation follows server cursors and records an explicit
   continuation when the configured safety bound is reached. Task snapshots
   likewise expose whether the requested bound may have been reached. No
   consumer may interpret a bounded snapshot as a complete archive.
6. Message acknowledgement remains an explicit Agent action. Journaling an
   event or reconciling an inbox never marks a message read or acknowledged.
7. Keep runtime attention separate from transport delivery. This state layer
   provides a durable queue and current snapshot; `commonsd` supervises the
   subscriber workers, and M8 adapters decide whether a runtime can be
   notified, resumed, or only receive the context at its next lifecycle
   boundary.
8. Persist enabled subscription targets in the same SQLite database. The
   daemon polls that registry, adds or removes workers without restart, and
   retries unexpected worker exits with bounded backoff. Each worker owns one
   Relay/Project/subscriber cursor and one Agent-specific reconciliation view.
9. Preserve the frozen daemon health contract. Public `GET /ready` returns only
   aggregate counts. Owner-authenticated `GET /subscriptions` returns redacted
   phases, event high-water marks, timestamps, counters, identifiers, and error
   codes. It never returns Relay credentials or inbox content.
10. Expose target lifecycle through the TypeScript-only
    `commons remote subscribe add/list/remove/status` command family. `add`
    verifies that the Agent exists, persists the target, and starts or reuses
    `commonsd`. These leaves are recorded separately from the frozen Python
    manifest and do not change Python 0.4 command behavior.
11. A reused daemon must prove private `GET /subscriptions`. When a healthy
    Python 0.4 daemon returns 404, or an earlier TypeScript daemon returns the
    incompatible old shape, stop it through the existing PID/identity guard,
    start the current TypeScript daemon, and verify readiness. Do not replace a
    daemon for timeouts, authentication failures, or an unsafe PID identity.

The required write order is:

```text
validate event -> commit exact event -> advance cursor -> reconcile snapshot
```

If event persistence fails, the cursor does not advance. If reconciliation
fails transiently, the durable event and cursor remain and reconciliation is
retried before a new stream is accepted.

Snapshot event IDs never move backwards within one bound Relay event stream.
ADR 0031 supersedes the unbound cursor-loss behavior: when a generation-capable
Relay cannot validate a surviving cursor binding, Commons clears the stale
journal and snapshot before resetting to event zero. A deliberate rewind that
retains the validated `stream_id` may still replay older events idempotently
without lowering the snapshot high-water mark.

## Consequences

- Relay restarts and duplicate delivery cannot silently lose or overwrite an
  event already accepted by the subscriber.
- Operators can inspect one local durable record even when the Relay is
  temporarily unavailable.
- The separate database adds one schema and backup target. M11 migration and
  backup documentation must include it.
- Reconciliation has bounded network and storage cost and reports incomplete
  windows instead of silently truncating them.
- Runtime-specific wake behavior remains a separate M8 acceptance gate. A live
  subscriber proves delivery into a durable local queue, not that an idle or
  terminated model loop consumed it.

## Evidence

`remote-subscription-store.test.ts` covers private file permissions,
idempotency, conflicting replay, Project isolation, and monotonic snapshots.
`remote-reconciliation.test.ts` covers cursor traversal, bounded inbox
continuation, and persisted inbox/task/lease snapshots. The existing event
subscriber and cursor-store suites prove write ordering, duplicate suppression,
single-subscriber ownership, retry, and Relay restart replay.
`daemon-subscription-process.test.ts` runs real Relay and daemon child processes
against real SQLite files. It proves dynamic registration and removal, Relay
restart, daemon `SIGSTOP`/`SIGCONT`, daemon restart, missed-event replay, and
final snapshot/event high-water agreement.
