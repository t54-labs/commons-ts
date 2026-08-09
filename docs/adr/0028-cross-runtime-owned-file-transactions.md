# ADR 0028: Cross-Runtime Owned-File Transactions

- Status: Accepted
- Date: 2026-08-09
- Owners: Agent Commons maintainers

## Context

Codex and Claude Code store hook configuration in JSON files. Cline stores one
JavaScript module per hook event. Earlier installers used different mutation
code, compared only a content digest before `rename` or `unlink`, and treated a
marker substring as ownership. A non-cooperating editor could replace a file in
the final check-to-replace or check-to-delete window. Marker-only content could
also cause Commons to remove a file it did not create.

Portable Node.js does not expose a content-conditional `rename` or unlink by an
already-open file descriptor. The installer therefore needs one explicit
ownership protocol that detects replacement, preserves unknown objects, and
recovers deterministically after interruption.

## Decision

All Codex, Claude Code, and Cline hook writes and removals use the same
owned-file transaction implementation.

1. Treat the configured runtime root as the trust boundary. Every descendant
   directory must be a real directory. On POSIX it must be owned by the current
   user and must not be group- or world-writable.
2. Read a destination through `lstat`, `open` with `O_NOFOLLOW` where available,
   `fstat`, bounded descriptor reads, and a final `lstat`. Record its device,
   inode, owner, mode, size, link count, and SHA-256 digest. Reject symlinks,
   non-files, oversized files, hard links, and writable-by-others files.
3. Serialize Commons writers with a private process-identified lock plus a
   private SQLite acquisition mutex. Reclaim and release through a random
   same-directory quarantine, then verify the moved object before unlinking it.
4. Persist one private same-directory transaction manifest before mutation.
   The manifest binds the operation, target basename, expected snapshot,
   transaction-specific temporary/quarantine names, next digest, and mode.
5. Prepare replacement content as a private exclusive file and `fsync` it.
   Revalidate the parent and destination snapshot. Move an existing destination
   to quarantine and verify the moved snapshot.
6. Publish only by creating a hard link at an absent destination. This is an
   exclusive operation: a destination that reappears is preserved and the
   transaction fails. Remove the temporary link through the same verified
   quarantine protocol.
7. Remove a managed destination by moving it to a transaction-specific
   quarantine, verifying the exact snapshot, and only then deleting it.
8. Recover a stale manifest before the next mutation. Pre-publish replacement
   states roll back; a published replacement or quarantined removal completes.
   Ambiguous states fail closed and retain evidence for inspection.
9. Recognize ownership structurally. Codex and Claude Code require the complete
   runtime-hook invocation sequence. Cline requires the generated module
   structure, exact target, marker, and event binding. A marker by itself is not
   ownership.

On Windows, POSIX owner and permission-bit checks are unavailable, so the
protocol relies on lexical containment, non-symlink directory traversal,
single-link files, descriptor/path identity, bounded content, exclusive files,
and hard-link publication. A filesystem without working local hard links is
reported as unsupported instead of falling back to overwrite-by-rename.

## Security Boundary

This protocol is not an operating-system authorization boundary against another
process running as the same user. Such a process already has the authority to
move or delete the user's files. The guarantee is narrower and testable:
Commons does not intentionally overwrite or delete an object that differs from
the snapshot it inspected. Detected races preserve the replacement or leave an
ambiguous object quarantined and return a bounded recovery error.

## Consequences

- The three runtime installers share one implementation and one fault model.
- Existing valid Commons hooks upgrade normally.
- Marker-only legacy or forged files are preserved as collisions.
- Broadly writable, hard-linked, foreign-owned, or ambiguous destinations
  require human repair before installation continues.
- Interrupted transactions are visible as private manifest/temporary files and
  recover on the next mutation.
- Network filesystems or policies that disallow local hard links cannot host
  managed runtime configuration.

## Verification

`npm run test:gate:m10:security` covers digest-to-replace and delete races,
write failures, stale manifests, pre/post-publish crashes, lock reclaim/release
ABA, marker forgery, hard links, symlinks, unsafe modes, foreign ownership where
the host permits observation, directory replacement, and clean retry for all
three runtime installers.
