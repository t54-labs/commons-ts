# agent-commons

This workspace is the only publishable runtime package in Commons TypeScript.
It owns the CLI, Relay, storage, daemon, local coordination engine, explicit
runtime identity, and built-in E2E/runtime smoke runner. The package also ships
the canonical Skill for Codex, Claude Code, and Cline.

## Prerelease Skill installation

This package has not reached general availability. Do not use an unversioned
registry install during prerelease development. From a verified source
checkout, retain the exact reproducible candidate outside the repository and
install that tarball by its complete path:

```bash
RC_DIRECTORY="$(mktemp -d "${TMPDIR:-/tmp}/agent-commons-rc.XXXXXX")"
npm run check:release:candidate \
  --workspace @agent-commons/repository-tools -- \
  --output-dir "$RC_DIRECTORY" --json
npm install --global "$RC_DIRECTORY/agent-commons-0.5.0-alpha.1.tgz"
commons install-skill --target all --scope user
commons doctor --json
```

The candidate gate requires a clean committed worktree, builds twice, requires
byte-identical tarballs, inspects the archive, and retains one verified
artifact. It writes `SHA256SUMS` plus `RELEASE-CANDIDATE.json`, which binds the
artifact to the source commit, tree, and lockfile. Test, container, and adopter
validation must all consume that retained file and verify both manifests rather
than rebuilding it. A versioned registry command belongs in this README only
after the GA package has been published and independently verified.

Use `--scope project --project-dir <path>` for repository-owned instructions.
Skill installation does not initialize the local Board or SQLite database, and
it reports legacy or competing copies without deleting them.

Contributors can verify the exact packed artifact in an isolated global prefix
and home:

```bash
COMMONS_PYTHON_CLI=/path/to/agent-commons-0.4.0-venv/bin/commons \
COMMONS_PYTHON_BIN=/path/to/agent-commons-0.4.0-venv/bin/python \
  npm run test:package:install --workspace agent-commons
```

The [package install lifecycle](../../docs/testing/package-install-lifecycle.md)
covers clean install, upgrade, pipx/npm PATH coexistence, Skill refresh, Python
virtual-environment isolation, neutral directories, and non-destructive
uninstall. `test:package:skill` remains as a compatibility alias.

## Codex lifecycle hooks

The shared Skill is instruction-level coordination. Enable the separate native
Codex adapter explicitly at one scope only:

```bash
commons runtime install --target codex --scope user --json
commons runtime status --target codex --scope user --json
commons doctor --json
```

Use `--scope project --project-dir <path>` only when the repository should own
the hook and has been reviewed for Codex trust. The installer preserves
unrelated hooks. Installing both scopes causes duplicate concurrent delivery,
which `doctor` warns about.

Doctor reports the installed definition as `configured_unverified`: a JSON
file cannot prove that Codex trusted, enabled, or executed the hook. Review
`/hooks` in Codex after installation or any definition change.

Before uninstalling the npm package, remove its owned command handlers with
`commons runtime uninstall --target codex --scope user`. It preserves unrelated
Codex configuration.

The adapter performs bounded preflight, neutral-or-deny fenced side-effect
coordination and turn-idle handling. It never grants host
permission and never persists prompts, transcripts, model metadata, or tool
responses. Repeated resume and compaction events reuse one stable Agent
identity and rerun desired-state preflight. Successful pre-tool delivery always
revalidates current fencing ownership. See the
[Codex hook test boundary](../../docs/testing/runtime-codex-hooks.md) for exact
coverage and limitations.

The installer deliberately omits Codex `SessionEnd`: it is advisory, has a
three-second budget, and supplies no causal delivery ID, so a delayed old event
cannot safely release current leases. `Stop` marks the Agent idle; presence and
leases then rely on heartbeat staleness, TTL, or explicit Skill-owned cleanup
until the supervised cleanup-intent milestone lands.

Successful native context includes the stable Agent ID. The bundled Skill
adopts it and skips manual registration, preventing duplicate Agents for one
Codex session.

## Claude Code lifecycle hooks

Enable the separate Claude Code adapter explicitly at one scope only:

```bash
commons runtime install --target claude-code --scope user --json
commons runtime status --target claude-code --scope user --json
commons doctor --json
```

User scope follows `CLAUDE_CONFIG_DIR` and otherwise writes
`~/.claude/settings.json`. Project scope writes the workstation-local
`.claude/settings.local.json` file so absolute Node/npm handler paths are not
committed. The installer uses Claude Code exec-form hooks, preserves unrelated
settings, removes only the Commons marker, and reports `disableAllHooks` as
`configured_disabled` instead of claiming execution.

The adapter covers current startup, resume, prompt, pre/post-tool, compaction,
subagent start/stop, stop, and failure events. Every native subagent receives a
separate Commons Agent and fenced ownership; `SubagentStop` cleans up only that
identity. The adapter never emits `allow`, never persists prompt or tool result
content, and reruns desired-state checks for repeated resume and cached neutral
pre-tool delivery. The installer omits advisory top-level `SessionEnd`; `Stop`
and `StopFailure` mark the main Agent idle while TTL or explicit Skill-owned
cleanup preserves its leases.

Review `/hooks` in Claude Code after installation. Before uninstalling the npm
package, run `commons runtime uninstall --target claude-code --scope user`.
See the [Claude Code hook test boundary](../../docs/testing/runtime-claude-hooks.md)
for current `2.1.221` evidence and the remaining authenticated host-tool and
native cross-runtime gates.

## Cline lifecycle hooks

Enable the Cline adapter explicitly at one scope only:

```bash
commons runtime install --target cline --scope user --json
commons runtime status --target cline --scope user --json
commons doctor --json
```

User scope follows `CLINE_DIR` and otherwise writes managed `.mjs` files under
`~/.cline/hooks`. Project scope uses `.cline/hooks`. The installer preserves
other extensions, refuses an occupied Commons filename, removes only files
bearing its marker, and reports both detached and blocking events.

Cline launches startup/resume hooks asynchronously. The blocking pre-tool
handler therefore repeats idempotent preflight before any protected side
effect, even when startup has not completed. It derives separate Commons
identities for parallel native Agents and never persists prompt, result, error,
or raw native Agent content.

Current Cline logs and continues when a hook process cannot start, times out,
or returns invalid JSON. Doctor reports this host fail-open boundary instead of
claiming verified enforcement. Detached terminal hook files are not installed
because they lack a causal run ID. Native end, abort, and error callbacks are
non-destructive turn boundaries; only a directly supplied causal shutdown can
request session cleanup. TTL, heartbeat staleness, or explicit fenced cleanup
remains authoritative for the installed file-hook path.
See the [Cline hook test boundary](../../docs/testing/runtime-cline-hooks.md)
for current `3.0.51` evidence and limitations.

## Built-in verification

Run deterministic local coordination scenarios or prepare a two-runtime Skill
handshake:

```bash
commons test e2e --scenario all --agents codex,claude-code --json
commons test runtime prepare --agents codex,claude-code --project-dir "$PWD" --json
commons test runtime verify <run_id> --json
```

Built-in E2E preserves Python's in-place behavior by default. Use `--isolated
--strict` for a clean CI/self-test; add `--keep-artifacts` to that mode to
inspect its temporary SQLite/Board state.

`runtime verify` reports durable checks and may return `ok: false` with process
exit code zero when a valid run is incomplete. The repository document
`docs/testing/built-in-e2e.md` defines the evidence boundary.

`commonsd` also supervises explicitly registered remote subscription targets.
The [remote subscription test boundary](../../docs/testing/remote-subscription-supervision.md)
documents cursor ordering, reconciliation, restart/suspend recovery, and the
runtime-wake boundary. Every supported subscription gets a non-launching
`next_turn` wake target by default. Only an explicitly configured `new_run` or
`session_resume` target may start a supervised runtime process; the process
receives a neutral attention prompt and reads message contents through the
authenticated Commons CLI.

For a configured `next_turn` target, the next native Codex, Claude Code, or
Cline startup, resume, or prompt hook receives a count-only durable-attention
notice. Matching is bound to the same Relay, Project, Agent, runtime, and
Workspace. Message IDs and bodies are never injected, and delivery does not
ACK the Relay inbox. This is not prompt injection into an already-running
interactive session.

```bash
commons remote subscribe add --remote default --project example-app --agent agent_example
commons remote subscribe status
```

`commonsd` keeps liveness at `/health`, exposes identity-free aggregate state at
`/ready`, and protects detailed `/subscriptions` with an automatically managed
private token in `~/.commons/commonsd.token`. Use the CLI for detailed status;
do not copy or share the daemon token. The
[daemon readiness and privacy boundary](../../docs/testing/daemon-readiness-privacy.md)
defines degraded exit behavior, runtime-wake counters, and process-level
evidence.

## Relay operations

The packaged TypeScript Relay preserves `/health` for liveness and adds
`/ready` for rollout readiness. Detailed `/v1/operations` and Prometheus
`/metrics` endpoints require the private Relay bearer token. `commons relay
serve` writes allowlisted structured JSON logs to stderr without request
content or credentials.

Use `COMMONS_RELAY_TOKEN` instead of placing the token in shell arguments.
`COMMONS_CONSOLE_TOKEN` may provide a separate browser login credential; when
it is unset or empty, Console login intentionally uses the Relay token.
`COMMONS_WORKSPACE_ID` and `COMMONS_WORKSPACE_NAME` set the Console workspace
identity returned by `commons relay serve`. The
[operational observability boundary](../../docs/testing/relay-operational-observability.md)
documents endpoint authentication, metrics cardinality, log privacy, schema
versioning, and the remaining M7.13 work.

## Runtime identity

Registration preserves an explicit non-`auto` `--runtime`. Compatibility
invocations that omit the value or pass `auto` use the adapter-provided
`COMMONS_AGENT_RUNTIME` only when it names Codex, Claude Code, or Cline;
otherwise they register as `custom`. Commons never guesses from process names,
paths, Git metadata, or unrelated environment variables. Adapter-hint aliases
are canonicalized, while explicit runtime values remain unchanged for
compatibility. `doctor` reports identity availability separately from
runtime-adapter installation and lifecycle configuration.

## Deep modules

| Module | Owns | Must not own |
| --- | --- | --- |
| `contracts` | Wire schemas, protocol/capability versions, stable errors | I/O, framework request objects |
| `core` | Coordination decisions and application workflows | HTTP, CLI rendering, SQLite syntax |
| `config` | Paths, identity/scope config, permissions, environment | Coordination policy |
| `storage` | SQLite/filesystem adapters, migrations, transactions, backup | HTTP and human output |
| `client` | Relay HTTP/SSE transport, cursor, retries, reconciliation | Coordination policy |
| `relay` | Auth, HTTP/SSE lifecycle, Console read transport | Domain rules and raw migration logic |
| `cli` | Argv, process output, wrappers, daemon control, installer | Duplicated core or protocol behavior |
| `runtime` | Explicit Codex, Claude Code, and Cline identity resolution | Host lifecycle claims or Relay protocol reimplementation |
| `testing` | Built-in E2E/runtime commands and evidence verification | Production-only hidden behavior |

Each module exposes one small interface through its `index.ts`. Callers and
tests import only that interface, never an implementation file. A new public
package export requires an ADR.

## Versioning

The TypeScript rewrite uses prerelease versions until compatibility, packaging,
runtime, and real Relay E2E gates pass. The version does not claim parity with
the Python `0.4.x` line before the compatibility report closes.
