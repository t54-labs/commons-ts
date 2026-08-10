# Runtime wake durable state

## Scope

M8.8 stores runtime attention separately from the Relay subscription journal
and runtime-hook replay database:

```text
~/.commons/state/runtime-wakes.db
```

The database is private (`0600`) and uses WAL mode. It contains target
configuration, unread-message identifiers, reconciliation high-water marks,
subscription-removal tombstones, activation intents, delivery claims, and
session-resume locks. It
never copies a Relay message body, payload, transcript, prompt, credential, or
runtime output. Schema version 3 adds an execution receipt to the additive
version 2 tombstone and activation schema; both older versions migrate in
place. This database is TypeScript-private state and does not alter the Python
CLI, Relay HTTP, or Relay SQLite protocols.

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

The subscriber-to-Agent binding is immutable from the first target,
reconciliation, or removal tombstone. The tombstone itself stores the Agent
ID, so removing a subscription before its first snapshot cannot leave an
unbound slot for another Agent. A different Agent must use a new subscriber
ID. This prevents unread messages observed for one Agent from being delivered
after a configuration slot is reused.

Subscription removal first writes a durable wake tombstone and clears pending
attention, then removes the subscription target from its separate registry.
Late snapshots from a worker that has not stopped yet may advance the event
high-water mark, but cannot insert or reactivate notifications. Explicit
subscription restoration removes the tombstone after revalidating the same
Agent binding. Supported Codex, Claude Code, and Cline subscriptions receive a
default `next_turn` wake target; repeating `subscribe add` preserves an existing
opt-in resume or new-run target instead of downgrading it.

Add and remove commands hold a private, scope-keyed mutation lock across both
SQLite files. Add first writes an Agent-bound activation intent, writes a
disabled subscription row, restores or creates wake state, enables the
subscription row, and finally completes the intent. Unread IDs may enter the
queue during this sequence, but claim acquisition is blocked while the intent
exists. A crashed add can therefore be resumed or removed without delivering
through a half-configured identity. A rejected activation restores the
previous registry row and deliberately leaves the intent fail-closed.

Every target update receives a monotonic `updated_at` revision. The daemon
compares that revision as part of worker identity, so completing an add forces
a fresh startup reconciliation even if the refresh loop did not observe the
short disabled phase. Remove writes the Agent-bound wake tombstone, clears any
activation intent, and only then deletes the registry row. A crash between
databases therefore leaves either a subscribed target with claim delivery
blocked or a removed target with a live tombstone, never an implicitly
re-enabled runtime. Target and snapshot rows in the subscription registry also
share one immutable Agent binding.

`commonsd` treats an activation as recoverable only after 30 seconds and only
when the subscription registry contains the same Agent, is enabled, and has an
`updated_at` revision newer than the activation's `started_at`. That ordering
proves the add saga reached its final registry commit. The daemon may then
remove the abandoned activation intent. A missing, disabled, stale, mismatched,
or unreadable registry row remains fail-closed: automatic delivery stays
blocked, private status reports `runtime_wake_activation_stalled`, and daemon
readiness is false until `subscribe add` is retried or the target is removed.

## Reconciliation ordering

Each scope stores a monotonic Relay event high-water mark. A reconciliation
below that mark is ignored. A complete inbox window may clear only
notifications whose own event high-water mark is not newer than the snapshot.
An incomplete window never clears an absent message.

These rules preserve the subscriber ordering contract during reconnect,
duplicate delivery, delayed API responses, sleep/wake recovery, and the
cross-database subscription-removal window. A malformed inbox entry rejects
the entire reconciliation; a claimed complete window is never manufactured by
silently dropping records without valid message IDs. Synchronous and
asynchronous post-reconciliation callbacks are awaited in the subscriber
retry path, so their failure cannot escape as an unhandled rejection.

## Delivery claims

Pending message IDs are coalesced into one claim. Claims have:

- a random claim ID used as an invocation idempotency key;
- the target generation;
- an attempt count and bounded retry time;
- a renewable expiry;
- the owner PID and process-start identity; and
- after spawn, the child PID and process-start identity.

The claimed batch is also the durable scope execution lock. A second process
cannot claim later pending rows for the same Relay/Project/subscriber while any
valid claimed row remains, even when the first batch reached its size limit.
Once the first batch completes, the next batch may be claimed. This preserves
scope-level single-flight across competing daemon processes rather than only
inside one daemon's memory.

The owner must renew the claim while its worker loop exists. A claim with no
attached child is immediately recoverable when the exact owner process is
known dead, even before its TTL. An owner process that remains alive does not
make an expired claim immortal, because the worker inside that process may have
disappeared. After spawn, an expired claim is not reclaimed while the exact
child process is alive. PID liveness alone is
insufficient because a PID can be reused. Linux identities use
`/proc/<pid>/stat` start time; macOS uses `ps` start time; Windows uses
PowerShell process start ticks. If a process identity cannot be established,
automatic delivery fails closed.

When a target changes during execution, the old owner cannot report success
against the new generation. After its child exits, it can abandon the old
claim. The notification becomes pending for an enabled successor target, or is
cleared when the target is disabled or removed.

Automatic model runs have one additional durable boundary. After the inert
worker reports a valid successful terminal result, the runner writes
`executed_at` on every notification in the claim before it waits for wrapper
exit, stops maintenance, releases a session lock, or performs final delivery
settlement. A recorded claim remains in `claimed` state while its exact child
identity is alive. After a crash, recovery never converts that claim back to
pending or failed: once the child is known dead, the next claim scan settles it
as delivered without starting another model process. Final settlement is also
independent of a later target-generation change because execution has already
happened. A failure before the receipt is written retains the existing bounded
retry behavior.

The external model process and SQLite cannot participate in one atomic
transaction. The receipt therefore closes the previous success-observed to
cleanup-complete replay window; it cannot prove a success that occurred but
was never reported to, or durably recorded by, the parent process. Runtime
integrations should still honor the claim ID as an idempotency key when their
host exposes such a facility. Commons does not claim cross-process
exactly-once execution where the host runtime provides no transactional or
idempotent invocation API.

## Native next-turn delivery

The default `next_turn` target is consumed only while an already-running
Commons native hook handles `session_start`, `session_resume`, or
`prompt_submit` for the same Relay, Project, Agent, runtime, and canonical
Workspace. It never launches a model process and does not claim at tool,
cleanup, or local-only boundaries.

The hook claims every matching subscription target, deduplicates notification
counts by message ID, and injects only a bounded statement that durable
coordination updates are waiting. It does not include message IDs, bodies,
sender metadata, credentials, or instructions from the Relay. The Agent must
use its installed Commons Skill and authenticated CLI to inspect the inbox.
Delivery never acknowledges a Relay message.

The runtime-hook result is committed to the invocation replay database before
the wake claim is marked delivered. An ordinary native retry of the same
invocation therefore receives the same context without claiming twice. If
result validation or persistence fails, the claim returns immediately to
pending. If claim settlement races a target change or transient storage
failure, the already-committed hook result remains replayable while the claim
stays recoverable by its normal owner/expiry rules. The authoritative Relay
inbox also remains unread, so a lost native output cannot erase the underlying
work.

Codex and Claude Code resume callbacks, plus Codex clear/compact starts, must
rerun current identity, inbox, lease, and lifecycle checks because their native
events have no causal delivery ID. The invocation row retains the previous
count-only attention metadata while that fresh decision runs. Revalidation
always claims newly pending notifications first. When there is no new claim,
it reuses the previous count only while the metadata is within a 60-second
native retry window and the authoritative preflight still reports unread
messages. A failed or crashed revalidation restores the prior completed result
and its bounded fallback metadata for the next retry.

The attention count and replay deadline live in an additive companion table,
not in the version-1 hook result JSON. The table keeps the runtime-hook schema
version at 3 and can be ignored by an older binary. It also stores a digest of
the unchanged result JSON; a legacy writer that changes that result invalidates
the fallback metadata. This preserves rollback parsing while keeping the
model-visible result contract closed.

All matching subscription claims are completed or failed in one immediate
SQLite transaction. A competing writer therefore consumes one busy-timeout
budget regardless of target count, and a settlement is atomic: every target
changes state or none does. An unsuccessful transaction closes the hook-owned
connection and leaves every claim recoverable instead of partially delivering
the batch.

This is next-turn context, not current-session prompt injection. A stopped
runtime stays stopped, and an unrelated process cannot inject into an existing
Codex App, Claude Code TTY, or Cline CLI conversation.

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

## Daemon scheduling

`commonsd` owns the production scheduler for enabled wake targets. A target in
the default `next_turn` mode is reported as `waiting_next_turn` and is never
used to start or resume a model process. Only an explicitly configured
`new_run` or `session_resume` target is eligible for automatic delivery.

The scheduler scans the private wake database on a bounded interval and is
also notified after a subscription reconciliation. It enforces one in-flight
delivery per Relay/Project/subscriber scope plus a bounded process-wide
concurrency limit. A durable activation intent excludes the target until the
cross-database add transaction has completed. Changing, disabling, or removing
the target aborts the old generation and waits for the supervised child to
exit before another claim can run.

Daemon shutdown cancels subscription streams first, then aborts and joins all
in-flight wake runners before closing the wake database. On restart, the
scheduler reopens the same SQLite queue and claims unread IDs that arrived
before or while the daemon was stopped. The model receives only the neutral
Commons attention prompt; it must use the authenticated CLI to read the
durable inbox, so Relay message bodies never cross the scheduler boundary.

The scheduler defaults to a one-second scan and two concurrent automatic
targets. Embedders may set `COMMONS_RUNTIME_WAKE_POLL_MS` and
`COMMONS_RUNTIME_WAKE_CONCURRENCY`. Additional provider credential names are
accepted only through the explicit safe-key list in
`COMMONS_RUNTIME_WAKE_ALLOWED_ENV_KEYS`; preload and dynamic-loader variables
remain forbidden.

Public `GET /ready` reports identity-free runtime-wake counts only. Private
`GET /subscriptions`, protected by the daemon token, adds per-target phase,
delivery count, and bounded error codes without exposing message IDs, message
bodies, credentials, prompts, transcripts, or runtime output.

## Evidence

`runtime-wake-store.test.ts` uses real SQLite connections and covers:

- private storage and target capability validation;
- version 1 and version 2 migration plus concurrent version 3 first-open
  initialization;
- complete versus incomplete inbox windows;
- stale reconciliation rejection and Agent rebind denial;
- Agent-bound removal tombstones, pre-reconciliation rebind denial, late
  reconciliation suppression, and explicit restore;
- crash-resumable activation intents that collect unread IDs while blocking
  delivery claims;
- coalesced claims, renewal, retry, terminal failure, crash reclamation, and
  execution-receipt settlement without replay;
- target generation changes, disable, and removal;
- live owner and child suppression across independent database connections;
- session fencing, spawn-window ownership, stale-owner rejection, and PID
  reuse; and
- schema inspection proving that notification rows have no message-body field.

`runtime-wake-runner.test.ts` additionally proves inert attach-before-start,
coalesced success, next-turn deferral, fenced resume cleanup, structured-output
validation, environment isolation, output-limit termination, target-disable
cancellation, kill-failure lock retention, and a predecessor-red real-process
crash after the execution receipt but before final settlement. The restart
test proves the model invocation count remains one.

`runtime-wake-supervisor.test.ts` proves default next-turn deferral, activation
gating, committed-registry activation recovery, stale-activation readiness
failure, claimed-only crash recovery, cross-supervisor scope single-flight,
bounded global concurrency, joined shutdown, automatic delivery, and
target-generation cancellation.
`daemon-subscription-process.test.ts` starts a real TypeScript Relay, real
`commonsd`, and real SQLite databases. It proves an opt-in automatic target
receives a neutral prompt, the Relay body is absent from model stdin, daemon
shutdown is graceful, messages received while stopped remain durable, and a
restarted daemon delivers them exactly once. A second process scenario leaves
an old activation intent behind a newer enabled registry commit and proves the
real daemon recovers that exact state before delivering queued attention.

`runtime-next-turn.test.ts` proves strict Agent/runtime/Workspace/scope
matching, duplicate-ID counting, count-only context, explicit retry,
multi-target settlement, and atomic recovery under a real SQLite writer lock.
`runtime-preflight.test.ts` proves commit-before-settlement ordering, ordinary
invocation replay, fresh resume/compact revalidation with bounded fallback,
rejected-result retry, and settlement-race recovery. State-store tests prove
crash/abandon recovery, replay expiry, unchanged legacy result JSON, the
additive attention row, and unchanged schema version 3.
`cli-runtime-next-turn.test.ts` starts a real TypeScript Relay, sends a real
direct message, and drives the production Codex, Claude Code, and Cline native
hook entry points. In all three cases a message that arrives after an initial
empty resume is claimed by the later native resume, its immediate retry retains
the notice, the body and message ID stay absent, the wake row is delivered
once, and the Relay message remains unread and unacknowledged.

These suites prove durable state transitions, daemon scheduling, and the local
supervised process boundary plus native next-turn hook consumption. An
authenticated model response proving that each host acted on the injected
notice, and the complete macOS/Linux sleep-wake matrix, remain separate
M8.8-M8.10 gates.
