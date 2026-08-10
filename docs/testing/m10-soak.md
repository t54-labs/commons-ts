# M10 restart and fault soak

## Purpose

The M10.8 gate proves that durable remote coordination recovers across process,
transport, database, and clock faults. It uses the built TypeScript CLI, Relay
HTTP and SSE routes, SQLite stores, cursor store, reconciliation loop, lease
transactions, and child-process lifecycle. It does not replace the focused
durability, lease-linearizability, migration, security, or performance gates.

Run it from the repository root on a POSIX host with Node.js 24.14.0 and npm
11.19.0:

```bash
npm run test:gate:m10:soak
```

The worktree must be clean and committed. The machine-readable report is
written atomically to `.cache/soak/m10-soak-report.json`. Schema version 2 binds
the run to its Git commit and tree, lockfile SHA-256, and the SHA-256 and byte
size of the CLI, subscriber worker, and contention worker that actually ran.
The cache is local and is not a release artifact. A failed run preserves its
isolated temporary root for diagnosis; a successful run removes all child
processes and temporary state.

## Topology

The runner starts:

- a real `commons relay serve` child using a temporary production SQLite
  database;
- an authenticated TCP proxy between the subscriber and Relay so connections
  can be severed without bypassing HTTP or SSE;
- a real durable subscription child with its own Commons home, cursor file, and
  remote-subscription SQLite database; and
- four independent Node.js processes that write directly through production
  Relay storage transactions while HTTP writes continue.

All credentials and Commons homes are generated inside the isolated run. Child
processes receive only a small locale, timezone, temporary-directory, and PATH
environment allowlist; they do not inherit arbitrary workstation credentials.

## Fault schedule

One deterministic 12-cycle run exercises all of these boundaries:

| Boundary | Injection and required recovery |
| --- | --- |
| Sustained flow | Publish and reconcile messages before, during, and after every fault |
| Subscriber restart | Graceful `SIGTERM`, then later ungraceful `SIGKILL`, retaining durable cursor state |
| Network partition | Twice destroy active proxy sockets, reject new connections, publish through the direct Relay endpoint, restore connectivity, and replay |
| Relay restart | Graceful `SIGTERM`, then later `SIGKILL`, reopening the same SQLite database and SSE history |
| SQLite contention | Four processes each register, send 15 messages, mutate tasks, and acquire, renew, and release fenced leases while 12 HTTP writes run concurrently |
| Sleep/wake proxy | Suspend the subscriber with `SIGSTOP`, publish while it cannot execute, resume with `SIGCONT`, and reconcile from its cursor |
| Clock changes | Move a separate Relay store backward two hours, renew without shortening expiry, move beyond expiry, acquire a successor, and reject the stale holder |

Transport read failures caused by a broken TCP stream are classified as
`relay_connection_failed`, so the durable subscriber reconnects. Invalid SSE
event syntax and schema remain non-retryable `relay_event_invalid` failures.

## Pass criteria

The gate requires:

- exactly two injected network partitions, two Relay restarts, two subscriber
  restarts, and one suspend/resume cycle;
- a nondecreasing subscriber event history;
- cursor, snapshot, subscription journal, and Relay audit high-water marks to
  converge on the same event ID;
- zero missing expected messages and zero duplicate durable events;
- unique Relay message bodies and successful SQLite integrity checks;
- monotonic fencing epochs and rejection of stale release after clock changes;
- completion within 180 seconds;
- subscriber RSS at or below 512 MiB;
- Relay SQLite size at or below 128 MiB; and
- subscription SQLite size at or below 64 MiB.

Repeated 2026-08-09 macOS arm64 diagnostic runs completed 12 cycles in 8.4 to
10.1 seconds. Each delivered all 110 expected messages, converged cursor and
snapshot at event 188, recorded zero duplicate events, and passed both integrity
checks. Maximum subscriber RSS ranged from 146.8 to 167.6 MiB. The Relay
database was 0.266 MiB; the subscription database ranged from 0.254 to 0.297
MiB. These runs predate schema version 2 artifact binding and calibrate the
budgets; the release candidate requires a fresh bound run.

## Test boundary

This is an accelerated deterministic fault soak, not a claim that a physical
laptop entered an operating-system sleep state. `SIGSTOP` and `SIGCONT` model
the relevant process property: no subscriber code executes while Relay events
continue to accumulate. Real TLS termination, internet routing, host suspend,
container supervision, and self-hosted backup behavior remain M12 clean-room
adopter responsibilities.

The gate never contacts a configured team Relay, publishes a package, deploys a
server, or mutates user state. It requires POSIX process signals and fails
explicitly on Windows rather than silently skipping the suspend/resume case.
