# ADR 0009: Keep Local Artifacts Inside the Commons Artifact Store

- Status: Accepted as a security compatibility correction
- Date: 2026-08-06
- Roadmap: REQ-S05, M3.6, M4.7, M4.10, M5.7, M10.6

## Context

Python 0.4 local artifact attachment already rejects a source path containing a
`..` component, a final source path that is a symbolic link, and any source
that is not a regular file. It copies binary data unchanged, redacts recognized
secrets from valid UTF-8 text, hashes the stored bytes, and records the source
and destination paths in SQLite.

The destination path is built from the unvalidated task ID:

```text
COMMONS_HOME/artifacts/<task-id>/<artifact-id>-<source-name>
```

A task value containing a path separator or traversal component can therefore
escape the artifact directory. An existing task directory can also be replaced
with a symbolic link before attachment. Python writes the destination before
opening its database transaction, so a failed metadata insert can leave an
untracked file. A generated artifact ID collision can overwrite evidence.

These behaviors contradict the artifact path-safety and audit requirements and
must not be preserved in the TypeScript replacement.

## Decision

1. Preserve the Python CLI surface, default `workspace` visibility, optional
   task association, `secret-risk -> human-only` policy, UTF-8 redaction,
   binary copy, stored-byte SHA-256 digest, SQLite row shape, list ordering, and
   show behavior.
2. Expand a leading user-home marker and resolve relative source paths against
   the CLI working directory before entering the storage layer.
3. Preserve Python's rejection of any source input containing a `..` path
   component, even when normalization would return to the original directory.
4. Reject a final source path that is a symbolic link and reject directories,
   sockets, devices, and missing paths. Store the canonical absolute source
   path after validation.
5. Permit the Python-compatible `unscoped` destination when no task is given.
   Otherwise require the task ID to be one nonempty path segment. Reject `.`,
   `..`, slash, backslash, and NUL. Task existence remains optional because
   Python permits attaching evidence before or outside a task lifecycle.
6. Refuse an artifact root or task directory that is a symbolic link. Resolve
   the destination parent and prove it remains inside the canonical configured
   artifact root before writing.
7. Create destination directories with mode `0700` and artifact files with mode
   `0600`. Use exclusive creation so an ID collision cannot overwrite an
   existing artifact.
8. Insert metadata and audit evidence in one immediate SQLite transaction. If
   the transaction fails, remove the newly written artifact file. A process
   crash between filesystem and SQLite commits remains recoverable orphan state
   for the later artifact reconciliation milestone; normal exceptions do not
   leave an orphan.
9. Publish the artifact audit event and refreshed status through the filesystem
   Board after the transaction commits. The Board does not expose artifact
   contents.

## Invariants

- Every `stored_path` is a regular non-symlink file below the configured
  canonical artifact root.
- Existing files are never replaced by attach.
- `sha256` is computed from exactly the bytes at `stored_path`, after text
  redaction when applicable.
- `secret-risk` cannot be downgraded from `human-only` by a CLI visibility
  argument.
- A failed database insert or audit append removes the file created by that
  attach attempt.
- Python 0.4 can list and show TypeScript-created artifact rows and can read the
  stored files.
- TypeScript can list and show Python-created artifact rows without moving or
  rewriting their files.

## Compatibility impact

Valid Python artifact operations keep the same argv and JSON fields. Invalid
task path segments, symlinked destination directories, destination collisions,
and metadata failures now fail closed instead of writing or overwriting outside
the trusted artifact store. Stable TypeScript error codes distinguish source,
scope, containment, collision, and persistence failures.

## Alternatives considered

### Preserve arbitrary task directory names

Rejected because task association is metadata, not authority to choose a
filesystem destination. Encoding arbitrary strings would avoid traversal but
would silently change normal operator expectations and complicate Python
interoperability. Valid Commons task IDs already fit one path segment.

### Store only the source path

Rejected because the source can change or disappear and may still contain a
secret. Commons needs an immutable redacted evidence copy and content digest.

### Follow destination symlinks

Rejected because an attacker or accidental local operation could redirect
evidence into another project, repository, or sensitive directory.

### Write the database row before the file

Rejected because a filesystem failure would leave a durable row pointing to
missing evidence. The selected order can clean up normal database failures and
will gain explicit orphan reconciliation in M4.10.

## Rollback

No schema migration is required. Python 0.4 can continue from the same database
and artifact directory. Reverting the validation code reintroduces traversal,
symlink escape, overwrite, and orphan-on-error risks and is not an acceptable
production rollback.
