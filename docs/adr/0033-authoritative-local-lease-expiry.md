# ADR 0033: Authoritative local lease expiry

## Status

Accepted on 2026-08-09.

## Context

Lease TTL is the ownership boundary, while the SQLite `state` column is a
materialized record of that boundary. The frozen Python local implementation
materializes expiry before conflict checks but not before lease list, resource
show, or local status reads. An elapsed lease can therefore appear `active` on
those local surfaces after the same lease is already inactive by Relay and
fencing semantics.

The TypeScript Relay already materializes elapsed leases before listing them.
Local runtime gateways also inspect local active leases through the list API,
so stale local rows can survive beyond presentation and influence cleanup and
recovery decisions.

## Decision

1. Treat `expires_at` as authoritative. An `active` row with
   `expires_at <= now` is expired even before its state column is updated.
2. Materialize all elapsed local leases transactionally before any local lease
   list or status snapshot.
3. Materialize the selected resource's elapsed leases before returning a
   resource detail view.
4. Append exactly one `lease.expired` audit event and outbox record for each
   successful state transition. Repeated reads remain idempotent.
5. Keep the existing acquire, conflict, and renewal transactions unchanged;
   they already materialize the relevant resource before deciding ownership.
6. Accept the local list/status difference from Python 0.4. The Python behavior
   exposes stale ownership and is not a compatibility guarantee worth
   preserving. SQLite schema and Relay protocol compatibility do not change.

## Consequences

- Local list, status, resource detail, Board reconciliation, and runtime lease
  inspection agree on active ownership.
- A read can persist an expiry transition and append audit/outbox evidence.
  This is intentional lazy materialization, not lease revocation by the reader.
- Filesystem Board publication remains recoverable through the existing
  outbox. `reconcileBoard` materializes expiry before synchronizing the Board.
- Existing Python databases remain readable and writable without migration.

## Evidence

`local-resource-lease.test.ts` advances a controlled clock past two lease TTLs,
then proves active list, resource detail, status, full history, and exactly-once
expiry audit behavior. Local golden-path, CLI lease, runtime gateway, and
lifecycle gateway tests retain their existing lease behavior.
