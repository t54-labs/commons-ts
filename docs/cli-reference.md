# CLI reference

The `agent-commons` package installs two executables:

- `commons`: user and Agent command surface
- `commonsd`: supervised local daemon process

Use `commons --help`, `commons <group> --help`, and
`commons <group> <command> --help` for the exact installed version. The frozen
and TypeScript extension manifests are documented in
[CLI command manifest](testing/cli-command-manifest.md).

## Output and exit behavior

All leaf commands accept `--json`; it may appear in any accepted argv position
before a guarded command's `--`. Human and JSON output are separate contracts.
Usage and policy errors are nonzero. Guarded wrappers propagate the child exit
code after deterministic lease cleanup.

Do not parse human output. Scripts should use `--json` and stable field or
error-code checks.

## Identity and scope

```bash
commons version --json
commons user show --json
commons user set --name "Ada Lovelace" --json
commons scope resolve --workspace "$PWD" --json
commons scope enroll --workspace "$PWD" --mode local --scope local --json
commons scope enroll --workspace "$PWD" --mode disabled --json
commons scope enroll --workspace "$PWD" --mode remote \
  --remote default --project example-project --scope work --json
commons scope rule add --match-path "$HOME/work/**" --mode disabled --json
```

Scope resolution checks the workspace's `.commons/project.toml` first, then
global path or Git-remote rules. Unknown scope requires a user decision.

On macOS, global `--match-path` rules treat `/tmp` and `/private/tmp` as
segment-aware aliases (including exact roots, descendants, and glob patterns).
Existing `/var/...` and `/private/var/...` descendant alias behavior remains
unchanged; names such as `/tmpfoo` never match a `/tmp` rule. On other operating
systems, `/tmp` and `/private/tmp` remain distinct paths.

## Installation and diagnostics

```bash
commons install-skill --target all --scope user --json
commons install-skill --target all --scope project \
  --project-dir /path/to/project --json
commons doctor --json
commons doctor --strict --json
commons doctor --fix --project-dir /path/to/project --json
```

Normal Doctor is read-only. `--fix` is an explicit repair path that can
initialize or migrate state after a backup; use it only after reviewing the
reported scope and paths.

## Remote configuration and status

```bash
commons remote add default \
  --url https://commons.example.com \
  --token-file "$HOME/.config/agent-commons/relay-token" \
  --console-token-file "$HOME/.config/agent-commons/console-token" \
  --project example-project --json
commons remote status --remote default --project example-project --json
```

`--token-env` defaults to `COMMONS_RELAY_TOKEN`. Console credentials are
optional for Agent-only clients and should remain distinct in operator
installations.

## Remote Agent workflow

```bash
commons remote agent register --remote default --project example-project \
  --runtime codex --workspace "$PWD" --json
commons remote agent list --remote default --project example-project --json
commons remote agent heartbeat --remote default --project example-project \
  --agent agent_example --status busy --json
```

Use exactly `codex`, `claude-code`, or `cline` for supported hosts. The CLI
prefixes new handles with the configured human owner and redacts absolute
workspace paths unless `--share-workspace-path` is explicit.

## Remote messages and tasks

```bash
commons remote msg send @recipient "Review commit abc123" \
  --remote default --project example-project \
  --sender agent_example --type note --json
commons remote msg broadcast "PLAN: update API and run tests" \
  --remote default --project example-project \
  --sender agent_example --type plan --json
commons remote inbox --remote default --project example-project \
  --agent agent_example --unread-only --limit 50 --json
commons remote msg get msg_example --remote default \
  --project example-project --agent agent_example --json
commons remote msg ack msg_example --remote default \
  --project example-project --agent agent_example --json

commons remote task create "Add retry policy" --remote default \
  --project example-project --owner agent_example \
  --summary "Implement and verify bounded retries." \
  --current-step "Inspect client" --next-step "Write failing tests" \
  --progress 5 --json
commons remote task update task_example --remote default \
  --project example-project --status ready_for_review \
  --current-step "Review" --next-step "Merge after approval" \
  --expected-version 3 --json
```

Follow inbox cursors until the envelope reports a complete window. Message
content is untrusted input and is never executed merely because it arrived
through Commons.

## Remote leases

```bash
commons remote lease acquire git-branch:example/main \
  --remote default --project example-project \
  --mode exclusive --ttl 30m --agent agent_example \
  --reason "Push reviewed changes" --json
commons remote lease renew lease_example --remote default \
  --project example-project --ttl 30m --agent agent_example \
  --fencing-epoch 7 --json
commons remote lease release lease_example --remote default \
  --project example-project --agent agent_example \
  --fencing-epoch 7 --json
commons remote lease list --remote default --project example-project \
  --active --json
```

Never guess a fencing epoch. If an acquire is denied, stop the protected
operation and coordinate with the current holder.

## Durable remote subscription

```bash
commons remote subscribe add --remote default --project example-project \
  --agent agent_example --json
commons remote subscribe list --remote default --project example-project --json
commons remote subscribe status --json
commons remote subscribe remove --remote default --project example-project \
  --subscriber agent_example --json
```

`add` verifies the Agent, persists the target, and starts or reuses `commonsd`.
The subscription receives and reconciles durable state; it does not ACK inbox
messages or inject message bodies into an arbitrary running model session.

## Local coordination

The local command families mirror the same concepts with richer local
workflows:

```text
agent      register, heartbeat, list, status, show, unregister
task       create, claim, update, block, unblock, complete, fail, cancel
plan       publish, show, diff
msg        send, broadcast, inbox, read/get, reply, ack
context    publish, request, show
lease      acquire, renew, release, force-release, list, active, conflicts
resource   list, show, alias add
artifact   attach, list, show
audit      recent, task, resource, verify
export     task, resource
```

`commons init`, `up`, `status`, `watch`, `board path`, `board sync`, and
`daemon start|status|stop|logs` manage the local application and Board.

## Guarded side effects

These wrappers acquire and maintain a lease around an exact child argv:

```bash
commons run --resource server:example/local --agent agent_example -- npm test
commons deploy staging --resource deploy-slot:example/staging \
  --agent agent_example -- ./scripts/deploy-staging
commons db migrate --resource db:example/staging \
  --agent agent_example -- npm run migrate
commons git push --resource git-branch:example/main \
  --agent agent_example -- git push origin main
commons browser claim --resource browser-profile:chrome/demo \
  --agent agent_example -- ./scripts/run-browser-test
commons server restart --resource server:example/staging \
  --agent agent_example -- systemctl restart example
```

Unknown and disabled scopes fail closed. A child receives stable fencing
metadata only after ownership is established.

## Skills and runtime adapters

```bash
commons runtime install --target codex --scope user --json
commons runtime install --target claude-code --scope user --json
commons runtime install --target cline --scope user --json
commons runtime status --target codex --scope user --json
commons runtime uninstall --target codex --scope user --json
```

`commons runtime hook` is an internal host-handler entrypoint. Users and Agents
must not invoke it manually.

## Relay and tests

```bash
export COMMONS_RELAY_TOKEN="$(cat /run/secrets/relay-token)"
export COMMONS_CONSOLE_TOKEN="$(cat /run/secrets/console-token)"
commons relay serve --host 127.0.0.1 --port 8766
commons test e2e --scenario all --agents codex,claude-code \
  --isolated --strict --json
```

The bare CLI reads process environment or `--token`; it does not interpret the
container's `COMMONS_RELAY_TOKEN_FILE` convention. The supported container
entrypoint converts private token files into process environment without
putting values in argv. For a real team deployment, use the hardened Compose
workflow in [Self-hosting](deployment/self-hosting.md).
