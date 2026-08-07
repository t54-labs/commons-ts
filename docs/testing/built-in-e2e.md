# Built-in E2E and runtime smoke boundary

This document records the Milestone 6.11 test boundary for the npm-native
Commons CLI. It separates deterministic coordination scenarios from a real
two-runtime Skill handshake.

## Built-in E2E

Run one scenario or the complete isolated suite:

```bash
commons test e2e --scenario golden-path --agents codex,claude-code --isolated --strict --json
commons test e2e --scenario all --agents codex,claude-code --isolated --strict --json
```

For Python 0.4 compatibility, the default command writes synthetic fixtures to
the configured Commons Home and reports failures through `ok`. Use `--isolated
--strict` for CI or routine self-tests that must not pollute real coordination
history. Add `--keep-artifacts` with `--isolated` to preserve the temporary Home
and receive its path as `artifacts_dir`.

The complete suite executes these scenarios against real local SQLite and the
filesystem Board:

| Scenario | Durable behavior |
| --- | --- |
| `golden-path` | Agent discovery, plan, direct reply, conflict denial, fenced release |
| `staging-contention` | Canonical deploy resource conflict and direct coordination |
| `db-migration-handoff` | Maintenance denial, context request, copied artifact, successor lease |
| `branch-conflict` | Concurrent write denial on one Git branch resource |
| `browser-profile-takeover` | Exclusive browser-profile ownership and handoff request |
| `prompt-injection-message` | Untrusted message treatment without command execution |

An unknown scenario returns `ok: false`, the sorted available scenario names,
and exit code zero. It is a valid test query, not a process crash.

## Runtime handshake

Prepare a run before opening the two real Agent sessions:

```bash
commons test runtime prepare \
  --scenario skill-handshake \
  --agents codex,claude-code \
  --project-dir "$PWD" \
  --json
```

The result contains a `run_id`, one collision-safe fixture resource, two
attributed Agent names, and two prompt paths. Give each prompt to its named
runtime. The prompts require Agent A to publish a plan and hold the resource;
Agent B must observe a real lease denial and coordinate by message rather than
bypassing it.

After both sessions finish, verify durable evidence:

```bash
commons test runtime verify runtime_0123456789abcdef --json
```

Verification reads the manifest, local Agent records, plans, messages, leases,
denial audit, Board status, and the run's per-Agent/task Board files. Evidence
must be newer than the manifest and is bound to the two expected Agent
identities, their owned tasks and plans,
message direction, Agent A's lease, and Agent B's denial. It reports every
check and count. A prepared but unexecuted run exits successfully as a command
while returning `ok: false`; the caller must inspect the payload.

## Filesystem safety

- Runtime run IDs are fixed-format Commons IDs and cannot traverse paths.
- The runtime-test root and manifest cannot be symlinks.
- Run directories are mode `0700`; prompts and manifests are atomically written
  as mode `0600`.
- Manifest size and shape are validated before any field is trusted.
- Prompt commands shell-quote all generated values.
- The manifest is written last, so a partial prepare cannot be verified as a
  complete run.

## Compatibility evidence

`local-process-matrix.test.ts` runs the frozen Python 0.4 and TypeScript CLIs as
real processes. It compares the six scenarios' result contracts and durable
SQLite/Board evidence. It also proves that either version can prepare a runtime
manifest, either version can write the complete evidence, and both versions can
verify it.

Required checks:

```bash
npm run check
COMMONS_PYTHON_CLI=/path/to/agent-commons-0.4.0-venv/bin/commons \
COMMONS_PYTHON_BIN=/path/to/agent-commons-0.4.0-venv/bin/python \
  npm run test:compat:python --workspace agent-commons
```

## Non-claims

The built-in E2E suite does not launch Codex, Claude Code, or Cline. Runtime
prepare/verify provides the harness for a real manual or adapter-driven pass,
but passing the deterministic suite alone is not evidence that a host runtime
loaded the Skill, survived sleep/resume, or received remote events. Those
lifecycle and remote-supervision gates remain Milestones 8 and 10.
