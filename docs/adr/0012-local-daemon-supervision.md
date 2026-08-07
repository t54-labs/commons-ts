# ADR 0012: Local daemon supervision and PID ownership

- Status: Accepted
- Date: 2026-08-06

## Context

Commons needs a lightweight local process for health, status, audit event reads,
and future runtime supervision. Python 0.4 stores a numeric PID, starts a
detached process, polls `/health`, and sends signals to the stored PID.

A PID file is not proof of identity. PIDs can be reused, files can be stale or
malformed, a process can exist without serving Commons, and an HTTP port can be
occupied by an unrelated service. Process existence alone also does not prove
that the daemon can open current Commons state.

## Decision

1. Ship a dedicated `commonsd` executable and make `commons daemon start
   --foreground` use the same server implementation.
2. Bind only to `127.0.0.1` by default. The local daemon exposes read-only
   `GET /health`, `GET /status`, and `GET /events` endpoints compatible with the
   Python 0.4 surface.
3. Health requires a successful HTTP response with `{ "ok": true }`.
   TypeScript additionally returns its PID so a controller can bind health to
   process identity. Python health responses without a PID remain supported.
4. Background start redirects stdout and stderr to a private append-only log,
   creates a detached child, and returns success only after the child reports
   healthy with the expected PID. Exit or timeout terminates the child, removes
   only its owned PID file, and returns the log tail.
5. PID files remain plain decimal text for Python compatibility. Invalid and
   dead PIDs are stale and may be removed without signaling a process.
6. Reuse a live PID only after the PID file, process liveness, HTTP health, and
   process identity agree. On POSIX systems, the operating-system command line
   must identify a TypeScript `commonsd` or Python `commons.daemon` process; a
   TypeScript health response must also report the same PID. Stop requires the
   same process identity and rejects a conflicting healthy response, while
   still allowing a known but unhealthy daemon to be terminated. A matching
   PID in an HTTP response is not trusted by itself, and an unrelated live PID
   is never killed.
7. SIGINT and SIGTERM stop accepting requests, close idle HTTP connections,
   remove the PID file only when it still contains the current PID, and exit
   cleanly. Repeated stop is idempotent.
8. `commons up` initializes local state, starts or reuses one healthy daemon,
   and returns both daemon and current status evidence.
9. Continuous `status --watch` and `watch` use the durable local outbox/cursor
   application API. The display interval also acts as periodic full
   reconciliation. Signals abort the iterator and allow the CLI to emit its
   final successful result.
10. The TypeScript daemon also supervises explicitly registered remote
    subscription targets from the private remote-subscription SQLite database.
    It discovers additions and removals without a daemon restart, runs one
    cursor owner per Relay/Project/subscriber tuple, and restarts a failed
    worker with bounded backoff.
11. Keep the frozen `/health` response compatible. Aggregate readiness is
    exposed at public `GET /ready`; detailed worker state requires the private
    daemon token at `GET /subscriptions`. Relay credentials, message bodies,
    and raw transport errors are never returned there.
12. Daemon shutdown aborts both event streams and in-flight reconciliation
    requests before closing the subscription database. A stopped target must
    release its cursor ownership before a replacement starts.
13. Runtime-specific wake/resume adapters use this process foundation in M8.
    The existence of a running subscriber is not a claim that an idle or
    terminated model loop consumed the delivered work.
14. `remote subscribe add` verifies daemon capability and bounded readiness
    after start/reuse. A healthy Python daemon returning 404, or an earlier
    TypeScript daemon returning the incompatible status shape, may be replaced
    only through the existing process-identity guard. Authentication and unsafe
    PID failures never authorize replacement. The replacement must pass private
    `/subscriptions` verification before the command succeeds.

## Failure behavior

| Condition | Result |
| --- | --- |
| Healthy compatible daemon already owns the port | Reuse it; do not spawn |
| Unrelated service returns a daemon-shaped health payload | Refuse reuse and never signal its PID |
| PID file is malformed or dead | Remove stale file; do not signal |
| PID points to an unrelated live process | Refuse stop with a structured failure |
| Child exits or cannot bind before readiness | Fail start, include log tail, clean owned PID |
| HTTP process exists but is unhealthy | Status reports `pid_alive` and `http_healthy` separately |
| SIGTERM during an active daemon | Graceful close, owned PID cleanup, zero exit |
| SIGINT during watch | Abort reconciliation loop and return success |

## Compatibility

- TypeScript status, logs, up, and stop accept a Python 0.4 daemon and PID file.
- Python status and stop accept the TypeScript daemon because the port, health
  endpoint, PID file, and signal contract remain compatible.
- The TypeScript health payload is an additive response field.
- No Relay, package publication, or production process is changed by this ADR.

## Verification

- Direct foreground `commonsd` endpoint and SIGTERM tests.
- Background start, readiness, reuse, status, log, stop, and repeated-stop
  tests with real processes.
- Occupied-port startup failure with log evidence and no stale PID.
- Malformed, dead, and unrelated-live PID tests.
- Continuous watch emits multiple snapshots and exits zero on SIGINT.
- Python-daemon/TypeScript-controller and TypeScript-daemon/Python-controller
  process matrices.
- Dynamic target addition/removal, Relay restart, daemon restart, and POSIX
  suspend/resume against real child processes and SQLite files.
- Frozen Python daemon detection, safe replacement with TypeScript, capability
  re-verification, and Python-controller shutdown of the replacement.
- Private token permissions and cleanup, unauthorized detailed-status denial,
  aggregate readiness privacy, registry-failure HTTP 503, and CLI exit 2.
