# ADR 0016: Canonical multi-runtime Skill installation

- Status: Accepted
- Date: 2026-08-06
- Milestones: M6.8, M6.9, M8

## Context

Commons must give Codex, Claude Code, and Cline the same coordination rules
without making a source checkout part of installation. The Python package used
runtime-specific copies and created a Python shim during Skill installation.
That couples model guidance to the old distribution and makes a supposedly
read-only onboarding step initialize unrelated Commons state.

Cline also needs an always-visible rule in addition to its Skill directory.
That rule can make the Commons preflight discoverable, but it cannot honestly
claim passive wake-up, deterministic lifecycle hooks, or enforcement.

## Decision

The `agent-commons` npm tarball contains one canonical `skill/SKILL.md` and one
small Cline bootstrap rule. `commons install-skill` copies the canonical Skill
byte-for-byte to these destinations:

| Runtime | User scope | Project scope |
| --- | --- | --- |
| Codex | `~/.agents/skills/commons` | `.agents/skills/commons` |
| Claude Code | `~/.claude/skills/commons` | `.claude/skills/commons` |
| Cline | `~/.cline/skills/commons` | `.cline/skills/commons` |

Cline additionally receives `commons-bootstrap.md` under `.cline/rules` in the
selected scope. `--target both` remains the compatibility alias for Codex and
Claude Code, while `--target all` installs all three runtimes.

Installation has these invariants:

1. It does not initialize the Commons home, Board, SQLite database, or a legacy
   executable shim.
2. It writes a same-directory temporary file through an exclusive, no-follow
   descriptor, sets mode `0644` on that descriptor, flushes it, and atomically
   renames it while preserving unrelated files.
3. It refuses symlinked or non-directory destination components below the
   explicitly selected home or project root. The root itself may resolve
   through a platform-managed symlink.
4. It reports legacy and competing Skill copies but never deletes them.
5. Doctor compares installed Skill and Cline rule hashes with packaged assets.
6. The Skill uses the npm CLI and requires an explicit runtime identity; it
   never registers the literal runtime `auto`.

## Consequences

One npm package update plus one `install-skill` invocation refreshes every
runtime's model-facing instructions. Existing Agent sessions still need to be
restarted because Skill discovery is owned by each host runtime.

The shared Codex path can also be discovered by Cline installations. Commons
reports that path as a competing Cline copy so operators can see the ambiguity;
it does not silently remove or rewrite it.

This decision establishes Skill-level support only. Runtime hooks, background
subscription supervision, resume handling, and pre-tool enforcement remain
separate M8 capabilities and must be reported independently by Doctor.

The installer rejects persistent symlinks and revalidates the directory chain
immediately before rename. Node does not expose a portable `openat`/directory-
descriptor rename API, so this is not a defense against a malicious same-account
process continuously replacing path components during installation. User and
project roots therefore remain operator-controlled trust boundaries.

## Verification

- unit and integration tests cover every target, both scopes, aliases, refresh,
  permissions, duplicate reporting, and unsafe destinations;
- Doctor verifies the canonical Skill and Cline rule independently;
- `npm run test:package:skill --workspace agent-commons` packs the exact npm
  artifact, installs it under a temporary global prefix, home, and working
  directory with host credentials and Node injection variables removed, and
  exercises its packaged `commons` executable.
