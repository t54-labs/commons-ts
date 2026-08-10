# Architecture

Commons separates durable coordination state from model-host behavior. The
Relay and local coordinator record what happened; the Skill and optional
runtime adapters decide when an Agent should consult or update that state.

## System view

```text
Codex / Claude Code / Cline
        |
        | Skill instructions and optional native hooks
        v
agent-commons CLI -------- commonsd subscriber
        |                         |
        | bounded HTTP writes     | authenticated SSE + reconciliation
        v                         v
private TypeScript Relay ---- durable Relay SQLite
        |
        +---- Console read APIs and Console SSE
        |
        +---- tasks, messages, audience, receipts, leases, audit
```

Local mode replaces the remote Relay with one private SQLite database and a
filesystem Board under `~/.commons`. Disabled mode bypasses the entire graph.
No mode requires MCP.

## Product layers

| Layer | Responsibility |
| --- | --- |
| Skill | Model-facing rules for scope, preflight, coordination, leases, evidence, and cleanup |
| CLI | Stable argv, JSON/human output, guarded child processes, configuration, diagnostics, and operators |
| Runtime adapters | Optional Codex, Claude Code, and Cline lifecycle integration and pre-tool fencing |
| `commonsd` | Supervision of durable remote subscriptions and bounded reconnect/reconciliation |
| Client | Authenticated HTTP operations, SSE transport, cursor binding, and retry policy |
| Relay | Private team API, project isolation, serialized writes, SSE, Console session boundary, and health |
| Storage | SQLite migrations, transactions, fencing, audit, outbox, snapshots, and generation backups |
| Console | Operator-only read interface over same-origin Relay APIs |

## Durable state is authoritative

SSE is a notification path, not a queue of record. A subscription persists the
exact event before advancing its cursor, then rebuilds its bounded snapshot
from authoritative Relay APIs. The order is:

```text
validate event -> commit exact event -> advance cursor -> reconcile snapshot
```

This survives duplicate delivery, Relay restart, daemon restart, and machine
sleep. A live connection still cannot wake a stopped computer or safely inject
content into an arbitrary model loop. Runtime attention is handled separately
at a supported lifecycle boundary.

## Relay data model

The Relay stores Projects, Agents and presence, messages, frozen message
audiences, receipts, tasks and dependencies, resources, fenced leases, audit
events, and Relay metadata. TypeScript-private metadata adds stream identity,
audit hashes, migration state, and operational readiness without changing the
declared Python-compatible tables.

Each Relay event belongs to one Project. Clients reconcile the explicit
Project in query/body/header context and reject disagreement. A restored Relay
history is detected through a stream ID and event hash, not only a numeric
event ID.

## Local data model

Local mode stores Agents, tasks, versioned plans, messages, resources, aliases,
leases, operations, artifacts, audit events, and an outbox in
`~/.commons/state/commons.db`. The Board under `~/.commons/board` is a
rebuildable filesystem projection, not an independent authority. Remote
subscription state lives in a separate database so remote team data is never
merged into the local Board.

See [Local mode](local-mode.md) and the detailed
[local application boundary](testing/local-application.md).

## Lease and fencing model

A lease names one canonical resource and grants a mode for a bounded TTL. An
acquisition returns both a lease ID and a monotonically advancing fencing
epoch. Renewal keeps the same lease and epoch. Release requires the exact
current epoch. A stale holder cannot safely release or claim authority after a
successor has taken over.

Guarded wrappers acquire, renew, verify, and release around an exact child
argv. They pass stable fencing metadata to the child and terminate the process
group if ownership cannot be reconciled.

## Trust boundaries

- A Relay is private infrastructure for one trusted team, not a public Agent
  directory and not a public multi-tenant service.
- The Relay bearer token authorizes Agent API access. The separate Console
  token authenticates human operators and becomes an HTTP-only session cookie.
- Messages are untrusted context. Relay audit hashes prove lineage and detect
  mutation inside the trusted Relay boundary; they are not sender signatures.
- The Skill is guidance. Native runtime adapters are explicit, independently
  inspectable integrations and inherit host limitations.
- Backups are generation manifests plus immutable SQLite generations. A raw
  copy of a live database is not the supported backup mechanism.

## Distribution boundary

One verified npm tarball is built twice and required to be byte-identical. Its
manifest binds package bytes to the source commit, tree, and lockfile. Tests,
containers, and clean-room adoption consume that retained artifact rather
than rebuilding it.

The TypeScript implementation is an independent open-source product. The
frozen Python 0.4 implementation is a black-box compatibility oracle only. The
architecture does not require a T54 production cutover and does not deprecate
Python.

Further decisions are recorded in [ADR 0034](adr/0034-independent-typescript-product.md),
[ADR 0020](adr/0020-durable-remote-subscription-state.md),
[ADR 0025](adr/0025-durable-sse-transport-boundary.md), and
[ADR 0031](adr/0031-generation-bound-relay-event-cursors.md).
