# ADR 0035: Failure-atomic SQLite backups

## Status

Accepted on 2026-08-09.

## Context

The local and Relay stores can create online SQLite backups while their source
database remains open. Writing that backup directly to its final path is not a
safe publication protocol. A process failure, integrity-check failure, or
filesystem error can leave a partial file at the operator's trusted backup
path. Cleanup that removes the final path can also destroy a previously valid
backup.

A backup helper must not change permissions on an existing user-selected
parent directory. It must also reject source aliases: a destination that is
the source itself or a hard link to it can corrupt the live database instead
of creating a recovery copy.

## Decision

1. Copy every SQLite backup to a private, uniquely named temporary database in
   the destination directory.
2. Set the temporary database mode to `0600`, verify `PRAGMA integrity_check`,
   apply any backup-only metadata, close it, reopen it read-only, and verify it
   again before publication.
3. Flush the temporary database before replacing the destination with one
   same-directory atomic rename. Flush the destination directory where the
   platform supports directory synchronization.
4. Delete only the uniquely owned temporary database and its sidecars on
   failure. Never remove or truncate the final destination during preparation.
5. Create a missing backup directory privately, but preserve the mode of any
   existing user-selected directory.
6. Reject destinations that resolve to the source path or share its device and
   inode. This includes direct paths, symbolic aliases that resolve to an
   existing source, and hard links.
7. Record Relay backup freshness in the live Relay only after the verified
   backup has been published. Stamp the same timestamp into the backup before
   publication so both surfaces describe the same successful operation.
8. Keep backup fault injection in process-only options. It has no CLI,
   environment, configuration, HTTP, or Relay control surface.

## Consequences

- A failure before publication leaves the previous backup byte-for-byte
  available and independently reopenable.
- A successful replacement publishes a complete private SQLite database; a
  reader cannot observe an intermediate copy.
- Backup atomicity depends on the source and destination temporary file being
  on the same filesystem, which the same-directory protocol guarantees.
- SQLite migration transactions remain the startup crash-recovery boundary.
  Backups remain the operator rollback boundary for upgrades and deployments;
  these are separate guarantees.
- The helper does not claim that a backup has reached remote media. Operators
  remain responsible for copying verified artifacts to their retention
  destination.

## Evidence

`sqlite-backup.test.ts` injects a failure immediately before publication and
proves that the previous destination and its parent-directory permissions are
unchanged, no temporary database remains, a successful retry publishes a
private verified replacement, and direct or hard-linked source destinations
are rejected.

`local-store.test.ts` and `relay-store.test.ts` exercise the same failure
through both shipping store APIs. The Relay test additionally proves that a
failed publication does not advance `last_verified_backup_at`, while a
successful backup stores one timestamp in both the live Relay and the
published copy.
