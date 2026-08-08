# Daemon Readiness and Privacy

The TypeScript daemon has three distinct local HTTP contracts:

| Endpoint | Authentication | Purpose |
| --- | --- | --- |
| `GET /health` | None | Process liveness and PID identity |
| `GET /ready` | None | Aggregate subscriber readiness only |
| `GET /subscriptions` | Private daemon token | Detailed owner-only diagnostics |

The CLI reads `~/.commons/commonsd.token` automatically. Do not copy this file
into a repository, share it with another user, or reuse the team Relay token as
the daemon token.

`remote subscribe status --json` is the supported detailed interface. It exits
with code 2 when the daemon, registry, or configured subscription workers are
not ready. Runtime-wake target failures are reported in the authenticated
detail without making unrelated subscription transport unavailable.
This distinction matters: a live daemon can still be unable to deliver remote
coordination events.

The same distinction is available through workspace diagnosis:

```bash
commons doctor
commons doctor --strict --json
```

Doctor reads the durable target registry without writing it. A remote workspace
with no enabled target does not require `commonsd`. Once at least one target is
enabled, Doctor requires daemon liveness and subscription readiness. The
default command keeps the frozen Python-compatible exit-zero behavior;
`--strict` returns code 2 when the report has `ok=false`.

## Public readiness shape

The public response contains only the PID and aggregate counters:

```json
{
  "ok": true,
  "pid": 12345,
  "ready": true,
  "subscriptions": {
    "configured": 2,
    "running": 2,
    "reconnecting": 0,
    "degraded": 0
  },
  "runtime_wake": {
    "configured": 2,
    "automatic": 1,
    "running": 0,
    "waiting_next_turn": 1,
    "activating": 0,
    "degraded": 0
  }
}
```

It never contains a remote, project, subscriber, Agent, cursor, message, task,
lease, local path, or external error. `automatic` counts explicit resume/new-run
targets; `waiting_next_turn` counts enabled default targets that deliberately do
not launch a model; `activating` counts unfinished cross-database add sagas.
Stale ambiguous activations and automatic-target failures increment `degraded`
and make readiness false. Detailed phases and bounded error codes require the
private daemon token.

## Automated evidence

Build before running the process tests so child processes execute the current
compiled package:

```bash
npm run build --workspace agent-commons
COMMONS_PYTHON_CLI=/path/to/frozen-0.4.0/commons \
COMMONS_PYTHON_BIN=/path/to/frozen-0.4.0/python \
  npx vitest run \
    packages/agent-commons/test/daemon-process.test.ts \
    packages/agent-commons/test/daemon-subscription-process.test.ts \
    packages/agent-commons/test/daemon-compatibility.test.ts
```

The suite uses real loopback sockets, child processes, file permissions, and
SQLite. It intentionally corrupts only an isolated temporary subscription
registry to prove readiness failure and CLI exit behavior.
