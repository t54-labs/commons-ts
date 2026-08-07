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
   provides a durable queue and current snapshot; M7.4 supervises the process,
   and M8 adapters decide whether a runtime can be notified, resumed, or only
   receive the context at its next lifecycle boundary.

The required write order is:

```text
validate event -> commit exact event -> advance cursor -> reconcile snapshot
```

If event persistence fails, the cursor does not advance. If reconciliation
fails transiently, the durable event and cursor remain and reconciliation is
retried before a new stream is accepted.

Snapshot event IDs never move backwards. If the cursor file is lost while the
SQLite journal and snapshot survive, older replayed events are accepted
idempotently and current Relay state may refresh the snapshot without lowering
its recorded high-water mark.

## Consequences

- Relay restarts and duplicate delivery cannot silently lose or overwrite an
  event already accepted by the subscriber.
- Operators can inspect one local durable record even when the Relay is
  temporarily unavailable.
- The separate database adds one schema and backup target. M11 migration and
  backup documentation must include it.
- Reconciliation has bounded network and storage cost and reports incomplete
  windows instead of silently truncating them.
- A supervised process and runtime-specific wake behavior remain separate
  acceptance gates; this ADR does not claim either one is complete.

## Evidence

`remote-subscription-store.test.ts` covers private file permissions,
idempotency, conflicting replay, Project isolation, and monotonic snapshots.
`remote-reconciliation.test.ts` covers cursor traversal, bounded inbox
continuation, and persisted inbox/task/lease snapshots. The existing event
subscriber and cursor-store suites prove write ordering, duplicate suppression,
single-subscriber ownership, retry, and Relay restart replay.
