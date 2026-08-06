# ADR 0013: Guarded process execution and lease renewal

- Status: Accepted
- Date: 2026-08-06

## Context

Commons wrappers control commands whose side effects can conflict across
Agents. A wrapper is useful only if denial happens before launch, argv reaches
the child without shell reinterpretation, operation evidence survives process
completion, and the protecting lease remains current for the whole command.

Python 0.4 acquires a local lease, records an operation, runs one child, records
the result, and releases the lease. It does not renew leases while a child is
running, so a long command can outlive its protection.

## Decision

1. `commons run` preserves every argument after `--` and launches with
   `shell: false`. The child inherits stdin, the invoking working directory,
   and the process environment. Stdout and stderr are captured separately.
2. Deploy, database, Git, and server wrappers use one guarded runner with fixed
   policy defaults. Browser claim acquires and retains a lease without creating
   a fictitious process operation.
3. Acquire the lease before recording or launching an operation. A policy
   denial returns exit code 2 and the child is never created.
4. Persist `operation.started`, then exactly one `operation.completed` or
   `operation.failed`. Store a shell-quoted, redacted display form that
   preserves argv boundaries and removes assignment, separate-option, known
   key-shape, and URL-authority credentials. Execution always uses the
   untouched argv array.
5. A child exit code is the wrapper exit code. A launch failure records exit
   127, releases the lease, and returns a structured CLI error with exit code 1.
6. Release with the exact holder and fencing epoch while ownership is still
   valid. Releasing an already released lease is idempotent; another inactive
   state is denied and cannot create false `lease.released` evidence. Release
   failure is not hidden by a successful child result.
7. Renew the same lease and fencing epoch at half of its configured TTL while
   the child runs. Independently check persisted ownership at least once per
   second and once immediately after child exit, so revocation is not delayed
   until the next renewal. Ownership loss aborts the child process group,
   records a failed operation, and fails closed.
8. Install SIGINT and SIGTERM handling before local state is opened. On POSIX,
   launch the child in its own process group. Forward the first signal, escalate
   to SIGKILL after a bounded grace period, and escalate immediately when the
   operator sends a second signal, so descendants cannot outlive the wrapper.
9. Missing child commands fail before SQLite or Board state is initialized.
10. Keep Python-compatible `operations` rows and audit event names. The richer
    local renewal payload is additive and matches the Relay renewal evidence:
    resource, fencing epoch, previous expiry, new expiry, and TTL.
11. Resolve workspace scope before any guarded side effect. This slice accepts
    only explicit local enrollment. Unknown, disabled, and remote enrollment
    fail before local state or the child is created; Relay execution remains a
    separate backend milestone.

## Wrapper policy table

| Command | Mode | TTL | Default reason | Child default |
| --- | --- | --- | --- | --- |
| `run` | caller value, default `write` | 30m | none | required |
| `deploy staging` | `exclusive` | 30m | `staging deploy` | required |
| `db migrate` | `maintenance` | 30m | `database migration` | required |
| `git push` | `write` | 15m | `git push` | `git push` |
| `browser claim` | caller value, default `exclusive` | 20m | `browser profile claim` | no child |
| `server restart` | `exclusive` | 10m | `server restart` | required |

## Failure behavior

| Condition | Result |
| --- | --- |
| Conflicting active lease | Exit 2; no child and no operation row |
| Executable does not exist | Failed operation with exit 127; release; CLI exit 1 |
| Child exits non-zero | Failed operation; release; propagate the child code |
| SIGINT or SIGTERM | Forward to the child group, then escalate if necessary; record its resulting code; release |
| Lease is revoked, renewal is rejected, or expiry is observed after resume | Terminate child group; failed operation; do not fabricate release; CLI exit 1 |
| Scope is unknown, disabled, or remote | Fail before child launch; never fall back silently to local coordination |
| Wrapper is killed with SIGKILL | Durable running evidence and TTL remain; no false completion is written |

## Compatibility and boundary

- Python and TypeScript can alternate guarded operations against the same local
  SQLite database and verify the same audit chain.
- Ordinary commands that finish before half their TTL do not gain extra
  renewal events. Long TypeScript commands add safe renewal evidence that
  Python can read and verify.
- This slice implements the existing local wrapper backend. It does not claim
  that a remote-enrolled workspace is protected by the team Relay. A separate
  scope-aware backend must acquire, renew, and release Relay leases through the
  durable remote client and pass real Relay E2E tests before that claim is made.
- No package is published and no Relay or external environment is changed by
  this decision.

## Verification

- Exact argv, no-shell, stdout/stderr, and child-exit process tests.
- Denial-before-side-effect and launch-failure cleanup tests.
- Specialized wrapper default and browser claim tests.
- Real bare-Git push from the invoking working directory.
- SIGINT and SIGTERM forwarding with lease cleanup.
- Automatic renewal and forced renewal-failure termination.
- Prompt revocation detection, fast-exit race closure, repeated-signal and
  ignored-signal process-group escalation.
- Scope gating, idempotent release, and structured secret redaction.
- Bidirectional Python 0.4/TypeScript operation, lease, and audit matrix.
