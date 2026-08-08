# Runtime wake durable state

## Scope

M8.8 stores runtime attention separately from the Relay subscription journal
and runtime-hook replay database:

```text
~/.commons/state/runtime-wakes.db
```

The database is private (`0600`) and uses WAL mode. It contains target
configuration, unread-message identifiers, reconciliation high-water marks,
delivery claims, and session-resume locks. It never copies a Relay message
body, payload, transcript, prompt, credential, or runtime output.

## Target generations

One target is keyed by Relay, Project, and subscriber. It names the Agent,
runtime, workspace, delivery mode, optional executable, optional session ID,
and timeout. Every update increments an immutable generation.

A claim records the generation it was created against. Target changes make an
old completion fail its compare-and-set check. Pending work may move to the new
generation, but a claimed notification is not made available to another model
process until its original owner and child have exited or the original owner
explicitly abandons it. Disabling or removing a target clears pending work and
prevents new claims.

The subscriber-to-Agent binding is immutable once the first reconciliation is
recorded. A different Agent must use a new subscriber ID. This prevents unread
messages observed for one Agent from being delivered after a configuration
slot is reused.

## Reconciliation ordering

Each scope stores a monotonic Relay event high-water mark. A reconciliation
below that mark is ignored. A complete inbox window may clear only
notifications whose own event high-water mark is not newer than the snapshot.
An incomplete window never clears an absent message.

These rules preserve the subscriber ordering contract during reconnect,
duplicate delivery, delayed API responses, and sleep/wake recovery.

## Delivery claims

Pending message IDs are coalesced into one claim. Claims have:

- a random claim ID used as an invocation idempotency key;
- the target generation;
- an attempt count and bounded retry time;
- a renewable expiry;
- the owner PID and process-start identity; and
- after spawn, the child PID and process-start identity.

The owner must renew the claim while its worker loop exists. An owner process
that remains alive does not make an expired claim immortal, because the worker
inside that process may have disappeared. After spawn, an expired claim is not
reclaimed while the exact child process is alive. PID liveness alone is
insufficient because a PID can be reused. Linux identities use
`/proc/<pid>/stat` start time; macOS uses `ps` start time; Windows uses
PowerShell process start ticks. If a process identity cannot be established,
automatic delivery fails closed.

When a target changes during execution, the old owner cannot report success
against the new generation. After its child exits, it can abandon the old
claim. The notification becomes pending for an enabled successor target, or is
cleared when the target is disabled or removed.

Target updates also set a durable cancellation request and shorten the old
claim's expiry. The runtime supervisor treats that flag or a failed renewal as
an instruction to terminate the owned child process; storage never assumes
that changing a row has itself stopped an operating-system process.

## Session locks

Codex and Claude Code resume targets also acquire a session-ID lock with a
monotonic fencing epoch. The lock records exact owner and child process
identities. The renewable expiry protects the spawn-to-attach window; a live
child protects an in-progress runtime even after that expiry or after the owner
exits. A daemon whose inner loop disappears cannot hold the session forever,
and a reused PID with a different start identity does not block recovery.

Callers must kill a just-started child if attaching either its notification
claim or session lock loses the compare-and-set race. The M8.8 production
runner must attach an inert supervisor child before that child is allowed to
launch the model runtime, so the model cannot write a session during the
spawn-to-attach window. Session lock TTLs are at least 30 seconds. Release
requires the exact lock ID and fencing epoch.

## Supervised model process

An opt-in `session_resume` or `new_run` delivery never launches the model CLI
directly from the subscription callback. The runner first claims the durable
notification IDs and, for resume, acquires the fenced session lock. It then
starts a private Node wrapper in its own process group. The wrapper remains
inert until its exact process-start identity has been attached to both the
claim and session lock. Only then does it receive the validated invocation over
IPC and start the model CLI with `shell: false`.

The wrapper owns model stdin and output. The neutral wake prompt is sent on
stdin, never argv, and contains no Relay message body. Runtime output remains
in memory and must contain the runtime's documented successful terminal event:
Codex `turn.completed`, Claude Code's non-error `result/success`, or Cline's
`agent_event/done`. Failure terminals and arbitrary valid JSON are rejected.
Output is reduced to exit, byte-count, truncation, and validity metadata.
Output above the fixed bound terminates the whole process group and is never
persisted.

While the model runs, the parent renews the claim and session lock. A failed
renewal, target generation change, disable, caller abort, timeout, IPC loss, or
parent exit terminates the process group. Normal and forced termination are
waited to process exit before the claim is retried, cleared, or completed and
before the session lock is released. If group exit cannot be confirmed within
the final hard timeout, the claim stays claimed and a child-fenced session lock
is deliberately retained; another runner cannot create a concurrent writer.

The wrapper never serializes Relay credentials or message payloads into IPC or
durable state. It starts with an explicit environment allowlist containing
basic OS paths, runtime config/auth, proxy/CA, and Commons config/auth values.
Unrelated cloud or database credentials are not inherited. Node preload,
dynamic-linker injection, and language preload variables are always rejected,
including when an embedding caller requests an additional credential key.
Custom provider or remote-token environment names require an explicit safe-key
allowlist entry from the embedding supervisor. The wrapper also starts with an
empty Node `execArgv`, so a daemon launched with `--require`, `--import`, or a
custom loader cannot execute that preload before claim attachment.

## Evidence

`runtime-wake-store.test.ts` uses real SQLite connections and covers:

- private storage and target capability validation;
- complete versus incomplete inbox windows;
- stale reconciliation rejection and Agent rebind denial;
- coalesced claims, renewal, retry, terminal failure, and crash reclamation;
- target generation changes, disable, and removal;
- live owner and child suppression across independent database connections;
- session fencing, spawn-window ownership, stale-owner rejection, and PID
  reuse; and
- schema inspection proving that notification rows have no message-body field.

`runtime-wake-runner.test.ts` additionally proves inert attach-before-start,
coalesced success, next-turn deferral, fenced resume cleanup, structured-output
validation, environment isolation, output-limit termination, target-disable
cancellation, and kill-failure lock retention against real child processes.

These suites prove durable state transitions plus the local supervised process
boundary. Subscriber integration, real authenticated model receipt, and
sleep/wake E2E remain separate M8.8-M8.10 gates.
