# Package install lifecycle

This gate verifies the exact npm tarball that would be published. It does not
install into the developer's real global prefix, modify real Agent Skills, or
remove an existing Python installation.

Run it with the repository's supported Node and npm toolchain:

```bash
COMMONS_PYTHON_CLI=/path/to/agent-commons-0.4.0-venv/bin/commons \
COMMONS_PYTHON_BIN=/path/to/agent-commons-0.4.0-venv/bin/python \
  npm run test:package:install --workspace agent-commons
```

The isolated test proves:

- a clean global install from the exact packed tarball in a neutral directory;
- native SQLite, Doctor, built-in E2E, and runtime-handshake execution;
- replacement of a synthetic older `agent-commons` npm package in the same
  prefix, isolated from any compatible-state import claim;
- detection and execution of the digest-verified frozen Python 0.4 executable
  before the npm executable in `PATH`, and correct npm selection when its
  prefix comes first;
- byte-identical refresh of the Codex, Claude Code, and Cline Skills plus the
  Cline bootstrap rule, while preserving unrelated user files;
- installation and status inspection of the packaged Codex, Claude Code, and
  Cline lifecycle hooks; execution of the exact generated Codex shell command
  and Claude Code exec-form command for lifecycle scenarios; execution of the
  exact Cline `PreToolUse.mjs` wrapper for protected lease acquisition and
  event-binding denial; plus marker-scoped removal before package uninstall;
- execution with an active Python virtual environment and poisoned
  `PYTHONPATH` without invoking or importing Python; and
- npm uninstall removes package executables while preserving `COMMONS_HOME`
  state and separately installed Agent Skills.

The verifier performs its own bounded build. Every npm and child-process call
has an explicit timeout. The test uses an isolated npm cache, prefix, home,
config, safe environment allowlist, and repository-external working directory.

## Optional compatible-state import

When a team independently chooses to move one compatible workstation from the
Python implementation to the TypeScript implementation, use this order:

1. Keep the prior Python installation available as the declared rollback
   artifact. Do not remove it before that adopter's compatibility and rollback
   checks pass.
2. Install the approved npm tarball or published version with the supported
   Node 24 and npm 11 toolchain.
3. Put the npm global bin directory before the pipx bin directory in `PATH`.
4. Run `commons doctor --json`. Its resolved CLI must be the npm executable;
   any legacy Python path remains visible as a duplicate.
5. Run `commons install-skill --target all --scope user` so every runtime gets
   the Skill bundled with that exact package.
6. Optionally enable each current lifecycle adapter at one scope. Use
   `commons runtime install --target codex --scope user` for Codex and
   `commons runtime install --target claude-code --scope user` for Claude Code,
   and `commons runtime install --target cline --scope user` for Cline;
   inspect each with `runtime status` and `commons doctor`.
7. Restart existing Codex, Claude Code, and Cline sessions. Skill files are
   loaded by the host runtime, not hot-swapped into an existing context.
8. Run the local and Relay smoke gates before enrolling additional workspaces.

Do not infer success from `npm install` alone. A stale pipx executable earlier
in `PATH` continues to run the Python CLI even though the npm package exists.

## Rollback boundary

Client rollback remains possible when the current schema compatibility gate
passes. Relay rollback is a separate self-hosted deployment and backup decision
governed by the adopter release gates; package installation is not permission
to replace any live Relay, including T54's Python production Relay.

## Uninstall behavior

Remove the npm runtime with:

```bash
commons runtime uninstall --target codex --scope user
commons runtime uninstall --target claude-code --scope user
commons runtime uninstall --target cline --scope user
npm uninstall --global agent-commons
```

This intentionally does not delete `~/.commons`, Relay configuration, SQLite
state, message history, or Agent Skill files. Destructive data removal is never
part of package uninstall. Run all marker-scoped runtime uninstalls first so a
host does not retain a command that points to a removed npm package. Project
hooks require the corresponding `--scope project
--project-dir <path>` command.
If the user also wants to remove the copied Skills, remove only the
Commons-owned paths after stopping Agent sessions:

```text
~/.agents/skills/commons
~/.claude/skills/commons
~/.cline/skills/commons
~/.cline/rules/commons-bootstrap.md
```

Project-scoped copies under `.agents`, `.claude`, or `.cline` are repository
configuration and must be removed by that repository's owner. Automated M8.9
coverage proves independent user/project removal for Codex, Claude Code, and
Cline, duplicate-scope diagnosis, and recovery of locks left by current or
pre-upgrade installers. Real host trust and authenticated execution remain
separate runtime gates.
