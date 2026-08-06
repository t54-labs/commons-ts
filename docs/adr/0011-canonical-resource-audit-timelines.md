# ADR 0011: Canonical resource audit timelines include aliases

- Status: Accepted
- Date: 2026-08-06

## Context

Local lease conflict detection resolves a registered alias such as `staging`
to its canonical resource, such as `env:fixture/staging`. Audit rows preserve
the resource spelling supplied to the operation. Python 0.4 and the first
TypeScript implementation queried audit rows only by the requested spelling
and a payload substring.

As a result, a lease acquired or renewed through `staging` correctly conflicts
with `env:fixture/staging`, but a canonical resource report can omit those audit
events. The ownership invariant is canonical while its evidence timeline is
fragmented.

## Decision

1. Resolve the requested audit subject through `resource_aliases` before
   querying events.
2. Treat the canonical ID, the normalized requested ID, and every currently
   registered alias for that canonical resource as one audit identity set.
3. Match both `audit_events.resource_id` and canonical JSON payload references
   against that identity set.
4. Preserve descending event order, limit behavior, row shape, hash content,
   and all non-alias Python query results.
5. Do not rewrite historical audit rows. Their original spelling is evidence
   and remains covered by the hash chain.

## Compatibility

For resources without aliases, output remains byte-for-byte compatible with
Python 0.4. For canonical resources with aliases, TypeScript intentionally
returns a strict superset: events recorded under any spelling of the same
canonical resource now appear in one timeline.

Python can reopen and append to the database because this correction changes
only the read query. No schema or stored row is modified.

## Verification

- A lease acquired through a bare alias appears when audit is queried by the
  canonical resource ID.
- The same lease appears when audit is queried by the alias.
- Alias registration, denial, renewal, release, and successor-epoch events can
  be exported as one canonical resource report.
- The existing real Python/TypeScript audit and Markdown export matrix remains
  byte-identical for non-alias resources.
