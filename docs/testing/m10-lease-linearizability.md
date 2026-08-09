# M10 lease linearizability stress

## Purpose

The M10.3 gate proves that independent Commons Relay processes sharing one
SQLite database expose a single lease history. It coordinates real Node.js
child processes through IPC barriers, but every acquire, renew, expiry, and
release goes through an independently opened production Relay store.

Run the gate from the repository root:

```bash
npm run test:gate:m10:leases
```

The schedule is deterministic and has no retry-on-failure behavior.

## Schedules

The gate executes 624 worker commands across three schedules:

1. Eight processes race for 24 distinct resources using four spellings of
   each canonical alias. Every round must commit exactly one fenced winner and
   seven durable conflict decisions.
2. Two processes using the same registered holder race renew against release
   for 64 leases. Release must commit exactly once. Renewal may linearize first
   and succeed, or second and return `inactive_lease`; no other outcome is
   accepted.
3. Two processes execute 48 expiry handoffs through canonical aliases. Every
   successor must receive the next fencing epoch. The expired holder's renewal
   must fail, a successor operation carrying the old epoch must return
   `stale_fencing_epoch`, and only the current epoch may release ownership.

Each schedule verifies active and historical lease state, exact audit-event
counts through an explicit 500-event window, monotonic fencing epochs,
canonical identity, and `PRAGMA integrity_check` after all workers exit.

## Linearization boundary

The authoritative linearization points are the production SQLite immediate
transactions in the Relay store. IPC is only a start barrier and result
channel. The parent closes its setup database before spawning workers and
opens a fresh verification handle after the processes stop, so assertions do
not rely on one in-memory store instance.

Logical clocks are supplied to every operation. This removes wall-clock
flakiness while still exercising TTL comparisons and durable expiry
materialization in separate processes.

## Test boundary

This test covers Relay storage concurrency and fencing semantics. Existing
HTTP and client tests cover transport mapping of the same operations. The gate
does not simulate process death during an SQLite statement, filesystem
failure, network partition, machine sleep, or sustained performance load;
migration fault injection and operational soak own those later M10 boundaries.
