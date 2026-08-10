# ADR 0040: POSIX-safe private SQLite path binding

## Status

Accepted on 2026-08-09.

## Context

`better-sqlite3` opens a database by pathname. A pathname-only preflight can
approve one inode and then let SQLite open a symbolic link, hard link, or
replacement inode. Calling `chmod(path)` after open is also unsafe because it
follows links and can change a victim file before Commons discovers the path is
not its database. The same problem applies to local, Relay, subscription,
runtime-hook, runtime-wake, startup-mutex, and configuration-mutex databases.

SQLite may legitimately create and remove `-journal`, `-wal`, and `-shm`
sidecars while another trusted process opens the same database. Safety checks
therefore need to distinguish a bounded sidecar lifecycle race from a stable
unsafe object.

## Decision

1. Create or open every mutable Commons SQLite file through one private path
   guard. The guard requires a current-user-owned private parent directory and
   a regular, current-user-owned, single-link database file.
2. Never open and close an extra descriptor for a live SQLite database or its
   sidecars. POSIX record locks are process-associated, so closing an unrelated
   descriptor can release locks owned by `better-sqlite3`, unlink a live WAL,
   and make committed writes invisible until the writer exits.
3. Inspect the path with `lstat`, let `better-sqlite3` perform the only database
   open, and bind the parent and file device/inode identity before and after
   that open. Normalize permissions only after rejecting symbolic, non-regular,
   foreign-owned, and multiply linked paths, then repeat the identity checks.
4. Reject pre-existing symbolic, non-regular, foreign-owned, or multiply linked
   `-journal`, `-wal`, and `-shm` files before opening the database. Revalidate
   current sidecars after WAL negotiation and critical mutations.
5. Retry only transient identity changes for optional SQLite sidecars, with a
   fixed bound and a one-millisecond delay. Stable symbolic links and hard
   links still fail after the bound; the final accepted state must be a private,
   current-user-owned, regular, single-link file.
6. Apply the same guard to file-lock mutex databases and verify identity before
   a protected action, before commit, and after commit.
7. Reject a replaced parent or main database on every explicit verification.
   Preserve the database and evidence; do not unlink or overwrite an object
   Commons can no longer prove it owns.

## Residual boundary

The public `better-sqlite3` API does not accept an already-open descriptor or
expose `SQLITE_OPEN_NOFOLLOW`, and Node.js has no portable `openat`-bound SQLite
VFS. A malicious process running as the same OS user could theoretically
perform an A/B/A pathname replacement entirely between two identity checks.
Opening a second descriptor to narrow that race is not an acceptable workaround
because it corrupts POSIX lock ownership. Self-hosted Relays must therefore run
under a dedicated service account with a private state directory. Eliminating
this residual requires a reviewed native VFS or driver capability and a new ADR.

## Consequences

- `COMMONS_RELAY_DB` can point outside `COMMONS_HOME` only when its parent and
  database satisfy the same private ownership rules.
- Existing single-link databases with overly broad mode bits are normalized
  between repeated path-identity checks. Links are rejected before SQLite is
  allowed to execute application statements.
- No CLI, HTTP, SQLite schema, or mixed Python/TypeScript protocol contract
  changes.
- Concurrent first-open tests remain release-blocking because they exercise
  legitimate sidecar churn alongside the new checks.

## Evidence

`private-sqlite.test.ts` covers private creation, WAL verification, symbolic
and hard-linked databases, a symbolic WAL sidecar, parent replacement, safe
mode normalization, and a live cross-process writer that remains visible after
a second guarded connection closes. `local-store.test.ts` and
`relay-store.test.ts` prove the shipping store entry points reject linked
targets without mutating them.
`runtime-configuration-lifecycle.test.ts` retains the file-lock mutex symlink
regression. The repeated local 12-Worker first-open barrier, real runtime
recovery matrix, daemon subscription process suite, and Relay stress gates prove
that sidecar validation preserves normal SQLite coordination without releasing
the driver's POSIX locks.
