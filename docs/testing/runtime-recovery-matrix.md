# Cross-runtime process recovery matrix

## Purpose

M8.10 proves that the exact installable `agent-commons` npm tarball keeps its
durable coordination contract across process and transport failures on macOS
and Linux. The gate uses production CLI entrypoints and production storage. It
does not import private implementation shortcuts from the source checkout.

Run it from the repository root with the pinned Node and npm versions:

```bash
npm run test:gate:m8
```

CI runs the same command on `macos-latest` and `ubuntu-latest` after the M7
mixed-version compatibility gate.

## Real components

Each run packs the current package, installs that exact tarball into an
isolated global prefix whose path contains spaces and `&`, and executes only
files from the installed package. The matrix starts:

- one real TypeScript Relay HTTP/SSE process;
- one real supervised `commonsd` process for each of Codex, Claude Code, and
  Cline;
- one real Relay SQLite database; and
- three private SQLite databases per runtime for subscription, hook replay,
  and durable wake state.

The three runtime adapters receive schema-valid native lifecycle payloads and
create stable Relay identities. Direct messages use the registered contact
codes and real Relay inbox/ACK APIs.

## Scenarios

The gate must complete all of these scenarios:

| Scenario | Required evidence |
| --- | --- |
| Threaded direct-message handoff | Codex sends to Claude Code; Claude Code replies to Cline in the same thread; each recipient reads and ACKs the exact message. |
| Daemon suspend/resume | A subscriber is stopped with `SIGSTOP`, receives a message while suspended, resumes with `SIGCONT`, and exposes count-only next-turn attention. |
| Daemon crash/restart | A subscriber is killed with `SIGKILL`, a message arrives while it is down, and a fresh product daemon recovers it. |
| Relay crash/restart | The Relay is killed and restarted on the same port, home, and SQLite database; every subscriber reconnects. |
| Stale-cursor replay | A subscriber cursor is fault-injected back to event zero, then replayed without duplicate user-visible delivery. |
| Durable next-turn attention | Native hook output contains only the unread count; it never contains the private message body and never ACKs the inbox implicitly. |
| Lease conflict and renewal | A second holder is denied, while the first holder renews the same lease and fencing epoch without an ownership gap. |
| Fenced release and takeover | A stale epoch cannot release ownership; exact release succeeds; a later holder receives a greater epoch; the old holder cannot release it. |

Every Relay and client database must finish with `PRAGMA integrity_check = ok`.
The runner also verifies one Relay restart and two daemon restarts and removes
successful-run artifacts and processes.

## Linux recovery defect covered by the gate

Linux containers may retain a killed child as a zombie when PID 1 does not
reap it promptly. `kill(pid, 0)` reports that PID as present even though it can
no longer run. The matrix exposed two production consequences: a dead daemon
could be reported as alive, and its cursor lock could block the replacement
subscriber indefinitely.

Production daemon, cursor-lock, runtime-configuration-lock, and runtime-wake
process checks now inspect Linux `/proc/<pid>/stat` and treat `Z` and `X` as
exited. Linux command inspection reads `/proc/<pid>/cmdline`; other POSIX hosts
use a trusted absolute `ps` path instead of resolving `ps` through an untrusted
`PATH`.

The shared process token includes Linux boot ID and process start ticks, or the
native process start identity on other supported hosts. A TypeScript daemon
writes that token to a private sidecar next to the legacy-compatible numeric
PID file. New sidecars also bind reuse to the immutable npm package version.
Version 1 sidecars remain valid ownership evidence for a safe one-time restart,
but they are not current-release reuse evidence. Stop and cleanup signals
require the exact marker; a markerless
legacy daemon on Linux must expose the same resolved `COMMONS_HOME` (or
`HOME/.commons`) through procfs, while other POSIX hosts require the native
process start time to fall within the bounded PID-write window. Markerless
Python ownership fails closed where neither proof exists. A stale PID therefore
cannot authorize signaling a different Commons home. Every later signal is
preceded by another comparison with the captured process token, and cleanup
removes only the original PID-file inode and sidecar contents.

Cursor and runtime-configuration lock acquisition/reclamation is serialized by
a private SQLite `BEGIN IMMEDIATE` mutex before the compatibility lock file is
changed. The lock file itself carries a random owner ID and process token and
is removed only when inode and content still match. This closes the TypeScript
stale-reclaimer ABA window while retaining the existing lock file for migration
compatibility. Runtime configuration mutexes live in the already validated
destination parent rather than a project-controlled `.commons` path. Their
parent and database are no-follow validated; symlinks, hard links, and
non-regular files fail closed.

## Explicit boundary

This is a real Commons process matrix, not an authenticated model-host matrix.
It proves the exact Codex, Claude Code, and Cline hook protocols, stable
identity, durable receipt, and coordination side effects through the installed
package. It does not prove that:

- an authenticated model generated a tool call in each native host;
- an authenticated model understood or solved a problem sent through the
  threaded direct-message handoff;
- Commons can inject a prompt into an already-running interactive turn;
- a stopped Codex, Claude Code, or Cline process is awakened by a next-turn
  target;
- closing and reopening a physical laptop is identical to the deterministic
  `SIGSTOP`/`SIGCONT` fault; or
- Windows, production Relay credentials, or production data passed this gate.

Codex has an additional explicit authenticated exact-package gate documented
in `runtime-codex-hooks.md`. That separate gate proves one real model-generated
protected file action on Codex `0.147.0-alpha.6.5`; it does not change the
cross-runtime recovery matrix boundary above or provide authenticated Claude
Code/Cline evidence.

Those claims require their own host, staging, and release evidence.
