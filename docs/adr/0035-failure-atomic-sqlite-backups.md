# ADR 0035: Generation-atomic SQLite backup and restore

## Status

Accepted on 2026-08-09; strengthened on 2026-08-09 after adversarial review.

## Context

The local and Relay stores create online SQLite backups while their source
database remains open. Writing directly to a replaceable SQLite path is not a
safe publication protocol. A process failure, integrity-check failure, or
filesystem error can leave a partial file at the trusted backup path.

Atomically replacing only the main database file is also insufficient. WAL and
SHM files are named from that path and belong to one database generation. An old
connection can keep those sidecars alive and later checkpoint stale pages into
a newly renamed main file. Deleting sidecars is not a repair because the old
connection can recreate them and deleting a live WAL can discard committed
transactions.

A backup can contain every message, identity, task, lease, and audit record.
Every file in its publication and restore protocol must therefore remain in a
private current-user-owned directory and must reject aliases to live state.

## Decision

1. Treat the requested backup destination as a versioned JSON manifest, not as
   a replaceable SQLite database. Store database bytes in the sibling private
   `<manifest>.generations` directory.
2. Copy each backup to a private, uniquely named temporary database in that
   generation directory.
3. Set the temporary database mode to `0600`, verify `PRAGMA integrity_check`,
   apply backup-only metadata, checkpoint, close, reopen read-only, and verify
   again.
4. Flush the temporary database and rename it once to a new immutable
   generation name. Bind its relative name, SHA-256 digest, and exact size in
   the manifest. Atomically replace only the manifest and synchronize both
   directories.
5. Delete only a uniquely owned unpublished temporary or generation file after
   a handled failure. Never modify a generation referenced by a published
   manifest.
6. Create missing publication directories privately and normalize owned
   existing directories to `0700`. Reject symbolic, foreign-owned, linked, or
   unstable files and directories.
7. Reject manifest destinations that resolve to the source path or share its
   device and inode. This includes direct paths, existing symbolic aliases, and
   hard links.
8. Resolve a backup only after validating the bounded manifest, generation
   name, private directory, owner, mode, link count, size, digest, SQLite
   integrity, and stable device/inode identity.
9. Record Relay backup freshness in the live Relay only after manifest
   publication. Stamp the same timestamp into the generation before
   publication.
10. Restore only from a resolved generation. Stage and verify a standalone
    destination database before one atomic rename. Ask SQLite itself to
    checkpoint and close the old destination first; if WAL, SHM, or rollback
    journal state remains, fail closed and require the operator to stop every
    process. Never delete a live sidecar to force a restore.
11. Keep fault injection in process-only options. It has no CLI, environment,
    configuration, HTTP, or Relay control surface.

## Consequences

- A failure before manifest publication leaves the previous manifest and its
  generation byte-for-byte available and independently reopenable.
- A successful update publishes a complete private generation. Old open
  connections and their sidecars remain confined to old generation paths.
- Previous generations remain available for explicit rollback and a later
  retention policy. They are never silently overwritten.
- Existing backup paths from the earlier prerelease raw-file format are not
  upgraded in place. Operators select a new manifest path and create one
  verified generation.
- Publication and restore atomicity depend on each temporary and final file
  being on the same filesystem, which the same-directory protocols guarantee.
- SQLite migration transactions remain the startup crash-recovery boundary.
  Backups remain the operator rollback boundary for upgrades and deployments.
- This protocol does not claim that a backup reached remote media. Operators
  remain responsible for copying the manifest and all retained generations to
  their retention destination as one backup set.

## Evidence

`sqlite-backup.test.ts` injects failures at every preparation and restore
boundary and proves that the previous manifest remains unchanged, unpublished
generations are removed, and a successful retry publishes a private
digest-bound generation. It mutates an old generation through WAL after a new
manifest is published and proves the current backup remains unchanged. It also
proves restore refuses a destination held open by another SQLite connection.

`local-store.test.ts` and `relay-store.test.ts` exercise the protocol through
both shipping store APIs. The Relay test proves a failed publication does not
advance `last_verified_backup_at`, while a successful backup stores one
timestamp in both live state and the published generation. The migration fault
matrix uses the formal restore API instead of deleting sidecars and copying raw
files. The inbox durability test uses the same restore path before proving
generation-bound cursor recovery.
