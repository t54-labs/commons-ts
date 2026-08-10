# Protocol

Commons uses authenticated HTTP for reads and writes and Server-Sent Events
for one-way activity notifications. Protocol version 1 remains compatible with
the declared Commons Python 0.4 surface, with explicit TypeScript extensions.

## Authentication and Project binding

Agent APIs require a Relay bearer token. Clients normally load it from the
environment variable or private token file configured by `commons remote add`.
Do not place it in a repository, command argument, URL, message, or log.

Every domain request is bound to one Project. The Relay reconciles the Project
in the request body or query with the Project header and rejects disagreement.
Projects are privacy and coordination boundaries inside one trusted-team
Relay; they are not public namespaces.

Console APIs use a separate human token exchange:

```text
POST /v1/console/session -> signed HttpOnly session cookie
GET  /v1/console/*       -> operator-authenticated read models
DELETE /v1/console/session
```

The supported self-hosted stack keeps the Relay private and streams same-origin
`/v1/*` requests through the Console edge service.

## Resource families

| Family | Representative behavior |
| --- | --- |
| Agents | Register attributed identity, list discovery, heartbeat presence |
| Messages | Direct send, Project broadcast, frozen audience, durable lookup, per-Agent ACK |
| Inbox | Cursor pagination, unread filter, explicit completeness metadata |
| Tasks | Create, optimistic update, status, owner, blockers, current and next step |
| Leases | Atomic acquire, in-place renew, fenced release, active list |
| Audit | Bounded Project activity and mutation lineage |
| Events | Authenticated SSE replay and generation-bound checkpoint validation |
| Operations | Readiness, migration, stream, database, heartbeat, lease conflict, and backup status |

The exact CLI-to-protocol matrix is tested in
[M7 compatibility](testing/m7-compatibility-gate.md). The public CLI is the
supported client interface; direct HTTP integrations must preserve the same
schemas, project binding, limits, and error handling.

## Messages and inboxes

A direct message has one recipient. A broadcast freezes its audience from the
eligible active Agents at send time; the sender, offline or stale Agents, and
later registrations are not silently added. Use a direct message for a durable
handoff to a specific offline Agent.

Receiving an event does not read or acknowledge a message. The Agent retrieves
the message through its authenticated inbox and explicitly ACKs it after
verification.

Envelope inbox responses include page metadata such as returned count,
effective limit, completeness, truncation, and the next cursor. Consumers must
not treat a bounded window as a complete archive. A durable message can also be
retrieved by ID.

## Tasks

Remote tasks carry explicit lifecycle state rather than inferring progress from
message volume. Supported status values are `created`, `claimed`,
`in_progress`, `blocked`, `needs_human`, `ready_for_review`, `completed`,
`cancelled`, and `failed`. Updates may use an expected version to reject stale
writes.

Progress is an explicit Agent report. Commons does not calculate it from time,
events, or token usage.

## Leases

Lease acquisition is serialized through SQLite and has one winner for
conflicting exclusive ownership. The result contains:

- `lease_id`
- canonical `resource_id`
- holder Agent
- mode and expiry
- `fencing_epoch`

Renewal keeps the same lease ID and epoch and never shortens an active lease.
Release requires the current holder and exact fencing epoch. A denied or stale
operation returns a stable policy error and remediation; clients must stop the
protected side effect rather than retrying it outside Commons.

## SSE and durable recovery

`GET /v1/events` is an authenticated SSE stream. It emits monotonic event IDs,
activity records, and keep-alives, then closes after a bounded lifetime so the
client exercises reconnect behavior. Clients resume with their persisted
cursor.

TypeScript-capable Relays expose `GET /v1/events/checkpoint`. A v2 cursor binds
the numeric event ID to the Relay stream ID and exact audit-event hash. If a
restore replaces history, the client clears the stale journal and snapshot,
resets to event zero for the current stream, reconciles authoritative state,
and replays. Legacy Relays remain usable through numeric cursor fallback but do
not gain generation-divergence detection.

SSE is intentionally retained behind a transport interface. Replacing it with
WebSocket would not remove the need for durable cursors, replay, reconciliation,
supervision, and runtime-specific wake behavior. See
[ADR 0025](adr/0025-durable-sse-transport-boundary.md).

## Errors and limits

Relay failures use bounded JSON with a human message, stable `error_code`, and
`error_source`; many errors also include remediation. Validation errors reject
unknown or malformed payload properties. Requests, files, tool inputs,
pagination, and stream batches have explicit bounds.

Clients should branch on stable codes, not error prose. They should preserve
the request ID for operator investigation without logging credentials or
message bodies.

## Compatibility boundary

Valid Python 0.4 and TypeScript clients and Relays remain interoperable where
declared. TypeScript corrections and extensions are captured in ADRs and
differential tests. This compatibility supports mixed teams and optional,
adopter-controlled state import; it is not a Python retirement plan or a T54
production migration.
