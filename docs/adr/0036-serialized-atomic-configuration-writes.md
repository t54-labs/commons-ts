# ADR 0036: Serialized atomic configuration writes

## Status

Accepted on 2026-08-09.

## Context

Commons persists workspace enrollment, global workspace rules, Relay
definitions, the human identity profile, event cursors, and the default daemon
configuration outside SQLite. A direct write can leave a truncated file after
a process or machine failure. A temporary name containing only the process ID
can collide when one process starts concurrent writes.

Atomic replacement alone does not protect a read-modify-write operation. Two
processes can read the same workspace-rule or Relay configuration, independently
append different entries, and then atomically publish two valid files. The
second replacement silently loses the first process's update.

Project-local `.commons` directories also belong to the trust boundary. An
enrollment must not follow a repository-controlled symbolic link and publish a
configuration outside the workspace.

## Decision

1. Use one private-file publication primitive for mutable non-database state.
   It creates a random UUID temporary file in the destination directory with
   exclusive creation, validates owner, mode, regular-file type, and link
   count, flushes the file, and atomically renames it into place.
2. Set Commons-owned configuration directories to `0700` and files to `0600`.
   Reject symbolic, non-directory, or foreign-owned parent directories. Verify
   the effective permissions after hardening on POSIX instead of trusting the
   `chmod` call alone.
3. Create the initial default configuration through a flushed temporary file
   and an atomic same-directory hard link. `EEXIST` means another process or a
   user configuration won; never overwrite that destination.
4. Give temporary files both a process ID and random UUID. Cleanup removes only
   the uniquely owned temporary file.
5. Serialize the complete load, mutate, and publish sequence for global
   workspace rules and Relay definitions with one private SQLite
   `BEGIN IMMEDIATE` configuration mutex. Atomic rename remains the publication
   boundary; the mutex prevents valid-but-lost concurrent updates.
6. Keep project enrollment as atomic last-writer-wins state because it replaces
   one complete choice rather than merging entries. Reject a symbolic
   `.commons` directory before creating its private `project.toml`.
7. Retain the event cursor store's stronger scope-specific lock and use the
   shared atomic publisher inside it. Identity replacement is also atomic but
   does not need a merge lock.
8. Keep write-fault injection in process-only options. It has no CLI,
   environment, config, HTTP, or Relay control surface.
9. Open and harden configuration directories through a no-follow descriptor;
   apply `0700` with `fchmod` and bind the descriptor to the published path.
   Capture that parent device/inode together with the temporary file inode.
10. Immediately before `rename` or `link`, verify the original private parent
    and temporary single-link file. After publication, verify the destination
    still names that inode and has the expected link count, then synchronize
    the same parent descriptor identity.
11. Cleanup only when Commons can still prove both the parent and temporary
    inode. If either identity changed, preserve evidence and fail closed rather
    than removing a path in a replacement directory.

## Consequences

- Readers see either the previous complete configuration or the next complete
  configuration, never an intermediate file.
- Concurrent `scope rule add` and `remote add` operations preserve every
  successful mutation.
- Failed publication preserves the previous file and leaves no temporary
  artifact when the parent remains owned. A replaced parent preserves the
  unpublishable temporary evidence in the original directory.
- The persistent `state/configuration-mutex.db` is internal coordination state;
  it contains no token, remote definition, scope rule, or user content.
- Existing project `.commons` directories become private on the next enrollment.
  A deliberately symlinked `.commons` directory must be replaced with a real
  directory before enrollment.

## Evidence

`config-filesystem.test.ts` injects every pre-publication failure, verifies
previous-file preservation and temporary cleanup, proves private permissions,
and proves create-if-absent never overwrites an existing default. It also
replaces the destination parent immediately before both rename and
create-if-absent link publication; both operations fail closed while the old
configuration and replacement directory remain untouched.

`scope.test.ts` and `remote-config.test.ts` release 12 real Worker processes at
one barrier and require all 12 independent rules or remotes to survive in a
valid private configuration. The scope tests also cover interrupted enrollment
and symbolic `.commons` rejection. Existing identity, event-cursor, bootstrap,
CLI, compatibility, and fuzz tests exercise the same shared publisher through
their shipping call paths.
