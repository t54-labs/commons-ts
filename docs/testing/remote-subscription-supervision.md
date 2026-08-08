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
subscriber ID, creates a non-launching `next_turn` wake target for supported
runtimes, and starts or reuses `commonsd`. Runtime preflight calls this
deterministic command; the Skill alone does not keep a process alive.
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
- Explicit `new_run` and `session_resume` wake targets are scheduled with one
  durable claimed batch per scope and bounded global concurrency, including
  when two daemon processes overlap. Default `next_turn` targets never launch
  a model process.
- A dead owner without an attached child is reclaimed from its exact process
  identity. A live or unprovable child remains fenced.
- Interrupted add activations recover only from a newer committed registry
  revision; ambiguous activations fail readiness and stay blocked.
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
The same suite proves that an opt-in automatic wake survives daemon stop and
restart without copying a Relay message body into model stdin.

## Explicit boundary

The daemon can receive and persist work while Codex, Claude Code, or Cline is
idle. It can start a separate new run or resume a known idle session only when
that target is explicitly configured and its runtime capability validates.
It cannot safely inject into an arbitrary interactive model loop. Default
delivery therefore waits for the next native startup, resume, or prompt hook,
which injects only count-only attention for the same Agent/runtime/Workspace.
Authenticated model evidence and the complete capability matrix remain M8
release gates.
