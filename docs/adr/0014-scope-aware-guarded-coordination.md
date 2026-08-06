# ADR 0014: Scope-aware guarded coordination adapters

- Status: Accepted
- Date: 2026-08-06

## Context

Guarded process behavior must be identical whether a workspace coordinates
through its private local Board or a team Relay. Duplicating child execution,
signal handling, renewal, and cleanup for each transport would create two
safety implementations. Falling back to local coordination in a remote scope
would be worse: the command would run while every other team Agent remained
unaware of its lease.

The deployed Python 0.4 Relay supports Agent heartbeats and fenced lease
acquire, list, renew, and idempotent release. It does not expose a remote
operation-record endpoint. The TypeScript client must remain compatible with
that protocol during migration.

## Decision

1. Keep one guarded process runner and place a coordination-session seam below
   it. Local SQLite and Relay HTTP are the two concrete adapters.
2. Resolve scope lazily after command validation and before the first
   coordination or child side effect. Unknown and disabled scopes fail closed.
   A remote scope must contain both Relay and Project identifiers.
3. The local adapter owns Python-compatible operation rows, hash-chain audit,
   Board publication, and local fenced leases.
4. The Relay adapter requires an explicit registered `--agent`, reports it
   busy before acquisition, restores idle presence on every handled exit, and
   uses the scoped Relay and Project for every acquire, inspect, renew, and
   release request.
5. Do not create a misleading local operation row for a remote command. Until
   the mixed-version Relay protocol gains a durable operation object, the
   adapter publishes a durable Project status message containing only state,
   resource, mode, lease ID, fencing epoch, exit code, and the already-shared
   lease reason. It never includes the command or child output. Relay lease and
   message audit form the shared evidence. Remote JSON omits `operation_id`.
6. Run independent single-flight renewal and ownership supervisors per child,
   so a half-open inspection cannot block renewal. Local inspection is capped
   at one second. Relay inspection runs at most every four seconds through a
   dedicated client with a one-second timeout and no retries, bounding a
   half-open ownership decision to five seconds. Short TTLs reduce the schedule
   interval to a minimum of 250 ms.
7. A stream is not the sole ownership oracle. SSE can reduce latency later,
   but reconnect, laptop sleep, or a half-open connection must not hide lease
   loss. Periodic authoritative reconciliation remains mandatory. After resume,
   an expired renewal or missing active lease terminates the child before the
   wrapper can report success.
8. Expose the acquired lease ID, resource, mode, fencing epoch, and Project to
   the child through `COMMONS_LEASE_ID`, `COMMONS_RESOURCE_ID`,
   `COMMONS_LEASE_MODE`, `COMMONS_FENCING_EPOCH`, and `COMMONS_PROJECT_ID`.
   Downstream systems can reject writes from a stale epoch.
9. Remote policy denials use exit code 2, matching local policy denial and the
   Python CLI. Preserve the Relay error code, source, details, and remediation.
   Transport, configuration, and launch failures use exit code 1.
10. Browser claim uses the same scope-aware adapter but intentionally retains
   its lease after the command returns. The caller releases it explicitly with
   the exact fencing epoch.

## Failure behavior

| Condition | Result |
| --- | --- |
| Unknown or disabled scope | Fail before coordination state or child launch |
| Incomplete remote enrollment | Actionable configuration error; no local fallback |
| Remote wrapper without `--agent` | Fail before any Relay request or child launch |
| Relay conflict | Exit 2; child never launches |
| Child launch failure | Release remote lease; CLI exit 1 |
| Relay renewal or ownership check fails | Terminate child group; do not claim release after ownership loss |
| Laptop resumes after lease expiry | First maintenance reconciliation fails closed |
| Relay release fails after a successful child | Surface the release failure; do not hide it |

## Resume boundary

A process-local JavaScript timer cannot guarantee that no child instruction
runs in the instant between operating-system resume and the first scheduled
reconciliation callback. The fencing environment makes downstream enforcement
possible, and this wrapper never reports success without a final ownership
check. A runtime wake/resume adapter that pauses work before reconciliation is
still required by Milestone 8 for the stronger zero-instruction guarantee.

## Verification

- Run the npm-built TypeScript CLI against real TypeScript and frozen Python
  0.4 Relay processes over authenticated HTTP.
- Exercise generic run, staging deploy, database migration, default real Git
  push, server restart, retained browser claim, conflict denial before side
  effects, missing executable cleanup, short-TTL renewal, and authoritative
  Relay-state revocation.
- Inject a real HTTP 409 renewal response to prove preservation of Relay policy
  metadata and exit code 2, and cancel during delayed acquisition to prove the
  post-acquire launch gate and fenced cleanup.
- Inspect each real Relay SQLite database for renewal evidence, final lease
  state, absence of false release audit, durable completed/failed outcome
  messages, and restored idle Agent attribution. Revocation is injected into
  the real test database because Python 0.4 exposes no force-release endpoint.
- Keep local guarded process, Python/TypeScript shared-state, and package gates
  unchanged.

No npm package is published and no production Relay is deployed or changed by
this decision.
