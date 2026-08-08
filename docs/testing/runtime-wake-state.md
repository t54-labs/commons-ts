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

This suite proves durable state transitions. Runtime process parsing,
termination, subscriber integration, real authenticated model receipt, and
sleep/wake E2E are separate M8.8-M8.10 gates.
