# ADR 0030: Preserve Active Lease Expiry During Renewal

- Status: Accepted
- Date: 2026-08-09
- Roadmap: M10.8

## Context

Commons stores lease expiry as an absolute epoch second. The original renewal
calculation replaced that value with `current_clock + requested_ttl`. That is
unsafe when the wall clock moves backward after time synchronization, machine
resume, or operator correction. An otherwise valid renewal could shorten an
active lease by minutes or hours. The same problem occurs when a holder
accidentally requests a shorter TTL than the time already remaining.

The M10.8 clock-jump scenario reproduced the issue in the production Relay
store. The local store used the same calculation and therefore had the same
behavior.

## Decision

1. A renewal computes `requested_expires_at` from the current clock and
   requested TTL.
2. The stored expiry becomes the greater of the previous active expiry and
   `requested_expires_at`.
3. Renewal never revives an expired lease. Expiry is materialized before the
   renewal decision, exactly as before.
4. Renewal keeps the same lease ID and fencing epoch. A successor can receive a
   higher epoch only after expiry or release and a new conflict-checked
   acquisition.
5. A holder that wants to relinquish ownership must use fenced release. Renewal
   is not a lease-shortening operation.
6. Local and Relay storage use the same rule.
7. The `lease.renewed` audit payload records the previous, requested, and final
   expiry plus `expiry_preserved`. The public renewal response remains
   compatible and does not add a required field.

## Compatibility

This is an intentional safety correction to the frozen Python 0.4 behavior,
not a schema or protocol migration. Existing TypeScript and Python clients can
renew against the TypeScript Relay because the response contract is unchanged.
Mixed deployments receive the semantics of the authoritative Relay. The final
M10.10 compatibility report must list this difference and link this ADR and the
user migration note.

## Evidence

Focused local and Relay lease tests move the injected clock backward, request a
short TTL, require the previous expiry to remain unchanged, and verify the new
audit evidence. The M10.8 matrix then moves the clock backward by two hours,
renews, advances past expiry, acquires a successor with a higher fencing epoch,
and proves that the stale holder cannot release the successor lease.

## Alternatives considered

### Trust a monotonic process clock

Rejected. Lease expiry is persisted across processes and restarts and is shared
through the HTTP protocol, so it must remain an absolute timestamp. A process
monotonic clock cannot be persisted as cross-process authority.

### Allow renewal to shorten a lease

Rejected. It makes clock rollback and a mistaken TTL indistinguishable from an
intentional ownership change. Fenced release already provides the explicit and
auditable ownership-ending operation.

### Increase the fencing epoch on every renewal

Rejected. Renewal extends the current holder's authorization; it does not
transfer ownership. Changing the epoch would invalidate in-flight work without
resolving the clock problem.

## Rollback

Do not restore the replacement calculation. A future expiry policy may replace
this rule only if it preserves non-revival, fencing monotonicity, local/Relay
parity, explicit release, durable audit evidence, and the M10.8 clock-jump gate.
