# Remote subscription supervision

Commons treats SSE as a notification transport and SQLite as the local durable
record. The TypeScript `commonsd` process supervises enabled subscription
targets stored in `~/.commons/state/remote-subscriptions.db`.

The TypeScript CLI owns the target lifecycle:

```bash
commons remote subscribe add \
  --remote default \
  --project example-app \
  --agent agent_example

commons remote subscribe list --remote default --project example-app
commons remote subscribe status
commons remote subscribe remove \
  --remote default \
  --project example-app \
  --subscriber agent_example
```

`add` verifies the Agent against the Relay, uses the Agent ID as the default
subscriber ID, and starts or reuses `commonsd`. M8 runtime preflight will call
this deterministic command; the Skill alone does not keep a process alive.
During the Python compatibility window, a healthy Python 0.4 daemon returning
404, or an earlier TypeScript daemon returning the incompatible old status
shape, can be replaced only through the PID/process-identity guard.
Authentication failures and unsafe process identities never authorize
replacement.

## Guarantees

- One worker owns each Relay/Project/subscriber cursor.
- Exact validated events are committed before `Last-Event-ID` advances.
- Startup and reconnect rebuild Agent inbox, task, lease, discovery, and status
  snapshots from authoritative Relay APIs.
- Relay connection failures retry inside the subscriber with bounded backoff.
- Unexpected worker exits restart under the daemon with bounded backoff.
- Adding, disabling, or removing a target takes effect without restarting the
  daemon.
- Daemon shutdown cancels event streams and in-flight reconciliation requests.
- `GET /ready` exposes aggregate counts without identities; detailed
  `/subscriptions` requires the private `0600` daemon token while `/health`
  remains compatible with Python 0.4 clients.

The inbox and task views are deliberately bounded. Their snapshots carry
completion or continuation metadata and are not archives. Messages remain
retrievable from the Relay by ID, and receiving a notification never ACKs a
message on behalf of an Agent.

## Recovery matrix

| Interruption | Expected recovery |
| --- | --- |
| Relay process restart | SSE reconnects with the persisted cursor and reconciles |
| Laptop suspend/resume | the expired stream aborts, reconnects, and replays missed events |
| Daemon process restart | the target registry and cursor reopen from disk before replay |
| Cursor file loss | the journal accepts duplicate replay while snapshot high-water marks stay monotonic |
| Target removal | the worker aborts, releases cursor ownership, and disappears from status |

`daemon-subscription-process.test.ts` proves the first three rows with child
processes and real SQLite files. POSIX suspend/resume is represented by
`SIGSTOP` and `SIGCONT`; Windows skips only that platform-specific scenario.

## Explicit boundary

The daemon can receive and persist work while Codex, Claude Code, or Cline is
idle. It cannot make a stopped model loop consume that work by itself. M8 owns
runtime hooks, notifications, resume behavior, and the honest capability
matrix for each runtime.
