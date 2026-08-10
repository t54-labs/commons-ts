# ADR 0039: Bounded control-plane file reads

## Status

Accepted on 2026-08-09.

## Context

Commons accepts message, plan, task, and context bodies through CLI `--file`
options. It also reads mutable scope, remote, identity, event-cursor, daemon
token, process-marker, and log files. Several of those paths previously used
`readFileSync` without a byte bound. A malformed, unexpectedly large, or
concurrently growing file could therefore allocate memory proportional to
attacker- or operator-controlled input before parsing or validation.

The Relay already limits an HTTP request body to 1 MiB, but that limit applies
after a remote CLI has loaded and serialized its input. Daemon log line slicing
also occurred only after the complete log had been read.

## Decision

1. Bound every CLI body read to 1 MiB. Read at most one byte beyond the limit
   so growth after the initial file metadata check is still detected. Reject
   non-regular input with a command-specific stable error code and perform no
   coordination write. Inspect the target before opening it, add `O_NONBLOCK`,
   and then bind the opened descriptor back to the inspected inode so a FIFO
   cannot block before type validation and a replacement cannot inherit trust.
2. Bound Commons-owned scope and remote configuration to 1 MiB, the human
   identity profile to 64 KiB, and the durable event-cursor configuration to
   16 MiB. The larger cursor budget preserves many independent subscriptions
   while still placing a deterministic ceiling on startup memory.
3. Open Commons-owned configuration without following symbolic links. Require
   a regular, single-link file owned by the current user and verify that the
   opened descriptor still identifies the path before reading. The same
   pre-open type check and non-blocking descriptor rule applies to
   configuration, runtime locks, Skill assets, and daemon metadata.
4. Permit an explicitly configured Relay or Console token file to follow a
   system-managed symbolic link, preserving container and secret-manager
   mounts. Keep its existing private-permission check and cap its contents at
   16 KiB.
5. Bound daemon control tokens and process markers to 4 KiB. Oversized,
   symbolic, multiply linked, foreign-owned, malformed, or concurrently grown
   metadata is invalid and never authorizes process control.
6. Read at most the final 1 MiB of `commonsd.log`, discard an incomplete first
   line, and return at most 10,000 complete lines. Reject symbolic, multiply
   linked, non-regular, or foreign-owned log paths.
7. Apply the same one-byte-over-limit descriptor reader to runtime installer
   files and lock revalidation. Cap packaged and installed Skill assets at 1
   MiB so a corrupted package or competing installation cannot trigger an
   unbounded duplicate scan.
8. Use private, flushed, failure-atomic publication for rotated daemon control
   tokens through the configuration writer accepted in ADR 0036.
9. Open `commonsd.log` for append only after validating a private stable parent
   and a current-user-owned regular single-link path. Use `O_NOFOLLOW`, bind the
   descriptor to the inspected inode, apply `0600` with `fchmod`, and pass that
   verified descriptor to the child process. Never chmod or append through the
   pathname after spawn.

## Consequences

- CLI and daemon memory use no longer scales with an untrusted file's full
  size.
- Oversized configuration fails before TOML or JSON parsing with a stable,
  bounded diagnostic. Existing valid Python-created state remains readable.
- A very large daemon log returns its complete bounded tail rather than its
  complete history. Persistent log retention remains the process supervisor's
  responsibility.
- A symbolic or hard-linked daemon log is rejected before daemon startup and
  its target is never chmodded or written.
- The limits are local product safety contracts. They do not change the Relay
  schema, HTTP protocol, SQLite data, message semantics, or Python retirement
  policy.

## Evidence

Focused tests cover exact-limit CLI input, sparse oversized files, non-regular
paths, non-blocking FIFO rejection, no-side-effect rejection, large-log tail
recovery, line-count capping,
symbolic and hard-linked log reads and startup writes, oversized daemon
metadata, missing configuration, symbolic
configuration, explicitly followed token files, and each configuration class's
stable failure behavior. Runtime installer and Skill lifecycle suites exercise
the shared descriptor reader. The full core, fuzz, and M10 security gates run
the same production entrypoints.
