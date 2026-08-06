# ADR 0007: Commit Lease Evidence Before Returning Policy Denials

- Status: Accepted with mixed-Relay compatibility gates
- Date: 2026-08-06
- Roadmap: M3.8-M3.9, M4.8-M4.9, M5.6, M7.10

## Context

The frozen Python 0.4 Relay establishes the lease mode matrix, canonical
resource behavior, immediate acquisition transaction, renewal identity, and
fencing requirements. Two implementation details do not preserve the intended
coordination evidence:

1. `lease.denied` is inserted inside a transaction that is then rolled back by
   the policy exception, so the denial is absent from the audit timeline.
2. Renewal expires a stale lease and appends `lease.expired`, then rolls both
   changes back when it raises `inactive_lease`.

The Python TTL parser also treats an explicitly supplied numeric zero as if the
field were absent because it uses a truthiness fallback. That bypasses the
subsequent positive-TTL validation and silently grants the default 30-minute
lease. Its complete-history list can likewise expose elapsed leases as
`state: "active"` until a different active-only operation performs expiration,
and a same-holder retry supplied through `ttl_seconds` suggests renewing for
the unrelated 30-minute default.

These are observable Python behaviors, but preserving them would contradict
the Relay's audit and lease-validation contracts.

## Decision

1. Keep acquisition and renewal state decisions inside `BEGIN IMMEDIATE`.
2. Represent expected policy denials as tagged transaction results. Commit the
   state and audit evidence first, then throw the stable policy error outside
   the transaction.
3. Persist exactly one `lease.denied` event for every conflicting acquisition,
   including a same-holder reacquisition.
4. Persist lease expiration and exactly one `lease.expired` event when renewal
   discovers that the lease TTL has elapsed, even though renewal returns
   `inactive_lease`.
5. Treat an explicitly supplied `ttl_seconds` value as authoritative. Reject
   zero, negative, non-integral, exponential-string, empty, and nonnumeric
   values with `invalid_lease_ttl`; apply the default only when the field is
   absent or null.
6. Preserve Python-compatible responses, error codes, conflict details, lease
   IDs, fencing epochs, and valid TTL behavior.
7. Keep protocol version 1 because valid request and response shapes do not
   change. Record the stricter invalid-input and additional-audit behavior in
   TypeScript prerelease notes and mixed-Relay fixtures.
8. Materialize elapsed leases and their audit events before returning either
   active-only or complete lease history.
9. Generate same-holder renewal guidance from the parsed TTL. Preserve a
   supplied duration string when present and otherwise emit the equivalent
   positive number of seconds.
10. Preserve Python local bare-alias normalization, including aliases such as
    `staging -> env:project/staging`, while rejecting an empty local resource
    identifier.
11. Reject local alias reassignment and late alias creation when the alias is
    already a fenced resource, has lease history, or has dependent aliases.
    Python's unconditional `INSERT OR REPLACE` can otherwise make an existing
    lease invisible through a newly remapped name.
12. Materialize local lease expiry before renewal and commit the expiry audit
    before returning `inactive_lease`. An elapsed local lease cannot be revived
    merely because no previous command happened to materialize its expiry.

## Evidence

The RelayStore lease tests prove:

- conflict and same-holder denials leave durable audit evidence;
- expiration discovered by renewal remains committed after the denial;
- active-only and complete-history reads materialize the same expiry state;
- explicit zero and malformed TTL values are rejected;
- same-holder renewal guidance retains `ttl_seconds` requests;
- release and renewal remain fenced and idempotent where specified;
- two real Node processes racing through independent SQLite connections have
  one exclusive-lease winner and one policy denial.

The local resource and lease tests additionally prove:

- bare aliases resolve before mode-conflict evaluation;
- denial audit rows and outbox entries commit before `PolicyDenied` is exposed;
- alias reassignment, late alias overlay, and dependent-alias orphaning fail
  without changing canonical ownership;
- fencing epochs advance across successor leases; and
- renewal materializes and preserves expiry instead of reviving ownership.

## Compatibility and migration

No schema or data migration is required. A TypeScript Relay can add
`lease.denied` or `lease.expired` events that a Python Relay omitted for the
same invalid request. Consumers must treat these as additional truthful audit
events, not duplicate lease transitions. During the mixed-Relay window,
differential tests compare valid lease state exactly and assert this documented
audit delta separately.

The local alias and expired-renewal checks are also intentional compatibility
corrections. Existing valid Python databases remain readable. An operation that
would remap a historical or active resource must keep its existing alias or use
a new unused alias; operators do not need to rewrite stored state.

## Alternatives considered

### Preserve the Python rollback behavior

Rejected because the code claims to append audit evidence while guaranteeing
that the exception removes it. It also leaves an expired lease's materialized
state stale after renewal has already determined that ownership ended.

### Commit and then reconstruct the denial in a second transaction

Rejected because the conflict decision and its evidence could drift between
transactions. A tagged result keeps the decision and audit append atomic while
still returning the existing policy error.

## Rollback

Reverting this decision requires removing the additional audit expectations
and restoring Python's truthiness fallback and unconditional local alias
replacement. It does not require a database rollback, but doing so would
knowingly reintroduce silent TTL extension, alias-based lease bypass, and
missing coordination evidence.
