# ADR 0029: Fair Relay Mutation Scheduling

- Status: Accepted
- Date: 2026-08-09
- Roadmap: M10.7

## Context

ADR 0003 keeps complete SQLite transactions behind the synchronous
`better-sqlite3` storage boundary. That decision preserves lease fencing,
message audience snapshots, audit records, and migration atomicity. It also
means an HTTP mutation occupies the Node.js event loop until its transaction
finishes.

The production-shaped M10.7 fixture exposed a burst-specific problem. One
broadcast to 500 registered Agents writes the message, immutable audience, 500
receipts, and audit evidence in one transaction. Twenty-four concurrent HTTP
broadcasts were individually bounded, but Fastify processed their synchronous
transactions back-to-back in one event-loop turn. The resulting maximum loop
delay was about 602 milliseconds even though all requests completed within the
one-second HTTP budget.

## Decision

1. Serialize Relay HTTP mutations through one FIFO promise tail per Relay
   process.
2. Yield one event-loop turn with `setImmediate` before each queued mutation.
3. Keep each storage operation intact. SQL statements, fencing checks, message
   audience capture, and audit writes remain inside the same synchronous
   transaction.
4. Do not queue read-only Relay, Console, health, metrics, or SSE operations.
5. Do not change direct local CLI or storage-module execution. The fairness
   boundary belongs to the concurrent HTTP server.
6. Convert both success and failure into a settled queue tail so one rejected
   request cannot poison later mutations.
7. Continue to rely on SQLite immediate transactions for linearization across
   separate Relay processes. The in-process queue is a fairness mechanism, not
   a distributed lock.

## Evidence

With 500 Agents and 24 concurrent broadcasts, the same macOS arm64 benchmark
reduced p99 and maximum event-loop delay from about 602 milliseconds to 42
milliseconds. HTTP request p95 remained 524 milliseconds, below its
one-second budget. Twenty-four SSE subscribers received the trigger event with
22.5-millisecond p95 latency while the large fixture remained open.

Lease, SSE, Console, identity, and observability regression tests pass with the
queue enabled. The cross-process lease stress gate remains authoritative for
fencing and multi-process linearizability.

## Alternatives considered

### Raise the event-loop budget

Rejected. The stall delayed unrelated health, Console, and event-stream work
and was reproducible under a realistic broadcast fanout.

### Split one storage operation into asynchronous SQL fragments

Rejected. This would weaken the atomic transaction boundary that protects
audiences, receipts, fencing epochs, and audit evidence.

### Move every transaction to a worker immediately

Deferred. A transaction-scoped worker remains the next option if a single
mutation exceeds the event-loop budget. The measured blocker was a burst of
bounded mutations in one turn, and fair scheduling resolves it without a new
RPC, native-addon, shutdown, or worker-recovery boundary.

## Rollback

Remove the HTTP scheduler only if a replacement preserves whole-transaction
execution, failure isolation, request ordering, shutdown behavior, and the
M10.7 event-loop budget under the same fixture. A worker replacement must also
pass the migration, lease, recovery, package, and container gates.
