# Commons Multi-Agent Demo

This recording-safe workspace shows Codex, Claude Code, and Cline agents
coordinating through Commons without touching real infrastructure.

The simulated deploys, migrations, reads, and pushes write only to
`.demo_state/*.log`. Commons state is isolated under
`.demo_state/commons-home`; the demo never reads or changes the user's normal
Commons home, a remote Relay, a real database, or a git remote.

## What It Demonstrates

- Agents announce plans and ownership before shared work.
- A deploy lease prevents a smoke test from observing unstable staging.
- A maintenance lease prevents a database read during migration.
- A branch lease prevents two simulated pushes from overlapping.
- Blocked Agents identify and message the current holder, wait, and retry.
- The demo recorder stores command-looking messages as data without executing
  them; authenticated model-host prompt-injection resistance is outside this
  example's automated test boundary.
- Codex, Claude Code, and Cline use the same CLI and protocol.

## Prepare

From the repository root:

```bash
npm ci
npm run build --workspace agent-commons
cd examples/multi-agent-demo
npm run demo -- reset
```

The reset command enrolls this directory in isolated local mode and removes
only its ignored `.demo_state` directory.

## Run the Agents

Open separate Codex, Claude Code, or Cline sessions in this directory and give
each one a role prompt from `prompts/`.

1. Start `agent-a-deployer.md`.
2. Start `agent-b-smoke-runner.md` while Agent A still holds the deploy lease.
3. Start `agent-c-db-migrator.md`.
4. Start `agent-d-db-reader.md` while Agent C still holds the database lease.
5. Start `agent-e-release-manager.md`.
6. Start `agent-f-security-reviewer.md` while Agent E still holds the branch lease.

Use longer operation durations for a visible recording:

```bash
npm run demo -- deploy deployer 45
npm run demo -- migrate db-migrator 35
npm run demo -- push release-manager 30
```

A lease denial is an expected success condition. It proves Commons stopped an
unsafe overlap before the simulated side effect began.

## Inspect the Story

Rerun the state view whenever needed:

```bash
npm run demo -- show
npm run demo -- commons agent list
npm run demo -- commons task list
npm run demo -- commons lease list --active
npm run demo -- commons audit recent --limit 50
```

The raw operation evidence is also available in `.demo_state/*.log`.

## Automated Proof

The package includes two independent test layers:

```bash
npm run test --workspace @agent-commons/multi-agent-demo
COMMONS_PYTHON_CLI=/path/to/frozen/commons \
  npm run test:matrix --workspace @agent-commons/multi-agent-demo
```

The process test executes the user-facing local demo. The Relay matrix registers
six Agent identities through independent TypeScript CLI processes and runs the
same conflict, handoff, ACK, completion, and cleanup stories against both the
TypeScript Relay and the frozen Python transition oracle. It does not claim to
launch six authenticated model hosts.

## Reset Safely

Stop the demo sessions, then run:

```bash
npm run demo -- reset
```

This command cannot delete state outside the selected demo root.
