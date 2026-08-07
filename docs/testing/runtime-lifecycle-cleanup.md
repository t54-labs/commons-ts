# Runtime Lifecycle Cleanup

M8.4 implements one shared lifecycle service beneath the runtime-specific
Codex, Claude Code, and Cline adapters. It separates a turn boundary from a
task or session boundary so a host `Stop` callback cannot release ownership
while the Agent is still working.

## Behavior

| Canonical event | Commons transition |
| --- | --- |
| `turn_stop` | Set the Agent to `idle`; retain persisted task and session leases. |
| `task_complete` | Reconcile the final inbox, release exact owned leases, then go offline. |
| `task_cancel` | Use the same cleanup order as completion; no success summary is fabricated. |
| `runtime_crash` | Release recoverable ownership and keep unresolved records retryable. |
| `session_end` | Reconcile final state, release ownership, then go offline. |

Terminal cleanup uses this order:

1. Atomically move the private session latch from `active` to `cleaning`. A
   live pre-tool invocation makes cleanup retryable instead of racing it.
2. Read one bounded unread-inbox window without injecting bodies or changing
   acknowledgement state.
3. Fetch the authoritative active lease set.
4. Compare every persisted session lease by resource, mode, holder, lease ID,
   and fencing epoch.
5. Delete persisted records that are already inactive.
6. Release each exact active grant with its fencing epoch. Also release exact
   same-Agent grants that are active on the coordinator but missing locally,
   covering a crash between remote acquisition and local persistence. Continue
   independent releases if one fails.
7. Fetch active leases again and compare them with the remaining private state.
8. Go offline and mark the session `closed` only when both views prove no
   ownership remains unresolved.

An invocation claim is renewed around remote or local operations. Losing that
claim stops cleanup immediately so a stale process cannot release ownership a
successor recovered. Partial failures keep only unresolved records for the
next idempotent retry.

Private state schema v3 rejects lease persistence once cleaning starts. If an
acquire returns after that transition, the pre-side-effect guard releases the
new grant with its exact fencing epoch and keeps the host tool call blocked.

The final coordinator read is a point-in-time check, not a Relay-wide lock.
The session latch serializes Commons runtime-hook processes that share the
private state database; Agent IDs and credentials must not be reused by an
unrelated external process during cleanup. M8.10 retains the cross-process and
disconnect stress boundary.

Final inbox failure does not strand protected resources: cleanup releases
ownership and reports the Agent offline, then returns a retryable inbox error.
On retry, the desired state is reconciled again without releasing an old grant.

## Reporting Boundary

The lifecycle result exposes only bounded counts and completeness metadata.
It does not automatically:

- acknowledge unread messages;
- publish a `DONE` or cancellation broadcast;
- complete a Commons task; or
- assume a host runtime task ID names a Commons task.

The Skill and the Agent remain responsible for meaningful task summaries and
explicit Commons task transitions when those identifiers are known.

## Automated Evidence

Run the focused gate with the repository's pinned Node 24 and npm toolchain:

```bash
npm exec -- vitest run --maxWorkers=2 \
  test/runtime-lifecycle.test.ts \
  test/runtime-lifecycle-gateway.test.ts \
  test/runtime-preflight.test.ts
```

The tests cover:

- idle turn ownership retention;
- exact fenced release and offline ordering;
- already-inactive record reconciliation;
- fencing mismatch and partial-release retry behavior;
- session-latch migration, active pre-tool serialization, and interrupted
  acquire rollback;
- recovery of active same-Agent grants missing from local state;
- a second ownership check that prevents offline state after a late grant;
- cleanup despite final inbox failure;
- idempotent replay and missing-adapter recovery;
- a real local coordinator backed by SQLite; and
- a real loopback Relay backed by SQLite, including audit evidence and proof
  that cleanup does not fabricate a message.

The full package gate passed after the session-latch remediation on 2026-08-07:
75 test files and 349 tests passed; 6 files and 34 tests were intentionally
skipped by their declared platform or external-runtime conditions.
