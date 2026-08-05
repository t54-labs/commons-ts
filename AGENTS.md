# Repository Working Agreement

## Product boundary

This repository is the clean-room TypeScript rewrite of Commons. Preserve the
observable behavior and stored data contracts of the Python implementation
until a documented compatibility decision explicitly changes them.

## Engineering rules

- Write code, comments, tests, commit messages, and documentation in English.
- Treat the frozen Python release as a behavioral oracle, not as code to copy
  mechanically.
- Keep one completed roadmap subtask per commit. Do not mix unrelated work.
- Add or update tests in the same commit as each behavioral change.
- Keep secrets, Relay data, user configuration, and generated databases out of
  Git.
- Do not publish packages, create remote repositories, deploy, or cut over a
  Relay without explicit approval.
- Run the milestone's required validation before committing and pushing.
- Preserve durable inbox, cursor, fencing, idempotency, and audit guarantees;
  real-time transport is never the source of truth.

## Migration discipline

- Maintain a compatibility ledger for CLI, HTTP, SQLite, filesystem, Skill,
  and package-install behavior.
- Prove mixed-version operation before replacing either the CLI or Relay.
- Every data migration must have a backup, forward test, rollback test, and
  recovery note.
- The repository may claim support for an operating system or Agent runtime
  only after that surface has passed an end-to-end test.

