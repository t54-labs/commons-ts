# ADR 0040: Descriptor-verified SQLite paths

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
2. Inspect with `lstat`, open with `O_NOFOLLOW`, keep the descriptor open while
   `better-sqlite3` opens the pathname, and compare parent and file device/inode
   identity before and after the SQLite open.
3. Change permissions only with `fchmod` after type, owner, and link-count
   checks. Never repair a database mode through a pathname.
4. Reject pre-existing symbolic, non-regular, foreign-owned, or multiply linked
   `-journal`, `-wal`, and `-shm` files before opening the database. Revalidate
   current sidecars after WAL negotiation and critical mutations.
5. Retry only transient identity changes for optional SQLite sidecars, with a
   fixed bound. Stable symbolic links and hard links fail immediately;
   continuously changing sidecars fail after the bound.
6. Apply the same guard to file-lock mutex databases and verify identity before
   a protected action, before commit, and after commit.
7. Reject a replaced parent or main database on every explicit verification.
   Preserve the database and evidence; do not unlink or overwrite an object
   Commons can no longer prove it owns.

## Residual boundary

The public `better-sqlite3` API does not accept an already-open descriptor, and
Node.js has no portable `openat`-bound SQLite VFS. A malicious process running
as the same OS user could theoretically perform an A/B/A pathname replacement
entirely between two identity checks. The guard narrows and detects ordinary
replacement races but cannot prove descriptor-bound SQLite open semantics that
the driver does not expose. Self-hosted Relays should therefore run under a
dedicated service account with a private state directory. Eliminating this
residual would require a reviewed native VFS or driver capability and a new
ADR.

## Consequences

- `COMMONS_RELAY_DB` can point outside `COMMONS_HOME` only when its parent and
  database satisfy the same private ownership rules.
- Existing single-link databases with overly broad mode bits are normalized
  through their verified descriptor. Links are rejected before any mutation.
- No CLI, HTTP, SQLite schema, or mixed Python/TypeScript protocol contract
  changes.
- Concurrent first-open tests remain release-blocking because they exercise
  legitimate sidecar churn alongside the new checks.

## Evidence

`private-sqlite.test.ts` covers private creation, WAL verification, symbolic
and hard-linked databases, a symbolic WAL sidecar, parent replacement, and safe
mode normalization. `local-store.test.ts` and `relay-store.test.ts` prove the
shipping store entry points reject linked targets without mutating them.
`runtime-configuration-lifecycle.test.ts` retains the file-lock mutex symlink
regression, and the Relay 12-process first-open stress proves bounded sidecar
revalidation does not reject normal SQLite coordination.
