# Multi-Agent demo matrix

Milestone M9.8 replaces the Python demo service, worker, and shell helpers with
the private `@agent-commons/multi-agent-demo` TypeScript workspace.

## Safety boundary

The demo is recording-safe by construction. Every simulated deploy, migration,
database read, and git push writes only under an isolated `.demo_state`
directory. It does not contact a production Relay, external server, database,
or git remote. Reset verifies that the deletion target is exactly a direct
`.demo_state` child of the selected demo root.

Messages remain untrusted input. The security story proves only that the Relay
transports a command-looking message as data and that the demo recorder stores
it as JSON-encoded text without creating the named output file. It does not
launch an authenticated model host or claim host-level prompt-injection
resistance; those boundaries are tracked separately in the
[runtime capability matrix](runtime-capability-matrix.md).

## Test layers

The demo has three complementary layers:

1. Unit tests validate `PaymentIntent`, worker output, duration bounds, state
   reset containment, migration state, and untrusted-message recording.
2. A child-process test drives the documented `npm run demo -- ...` surface
   through reset, explicit local enrollment, registration, plan, broadcast,
   fenced deploy, context publication, task completion, and state inspection.
3. The Relay matrix starts actual Relay processes on reserved loopback ports
   with separate SQLite databases and drives them only through child TypeScript
   CLI processes and read-only Console HTTP verification.

## Relay compatibility story

The matrix registers six roles:

| Role | Runtime |
| --- | --- |
| deployer | Codex |
| smoke runner | Claude Code |
| database migrator | Codex |
| database reader | Claude Code |
| release manager | Codex |
| security reviewer | Cline |

It then proves three independent conflict and handoff paths:

- a deploy holder blocks smoke on `deploy-slot:commons-demo/staging`;
- a maintenance holder blocks read access to `db:commons-demo/staging`;
- a release holder blocks a competing write to `git-branch:commons-demo/main`.

For each path, the contender receives a structured `lease_conflict`, sends a
direct coordination message, the holder reads and ACKs it, the protected child
finishes and releases its fenced lease, and the contender retries successfully.
The final assertions require six completed tasks, no active leases, all six
typed plan broadcasts, persisted ACK receipts, operation evidence, byte-stable
suspicious-message transport, and inert recording by the demo logger.

The same TypeScript clients run once against the TypeScript Relay and once
against the frozen Python transition oracle. A missing oracle is a hard failure
for the bounded CI gate:

```bash
COMMONS_PYTHON_CLI=/path/to/frozen/commons npm run test:gate:m9:demo
```

The ordinary workspace test may skip the Python case for contributor
convenience, but it still runs the real TypeScript Relay path.

## Cleanup

Every Relay and guarded operation starts in its own process group. Test teardown
gives the guarded CLI its full graceful-shutdown budget, tracks independently
detached descendants, escalates every surviving process group, confirms that
the tracked PIDs exited, closes listeners, and removes all temporary homes,
SQLite files, and demo state. A dedicated regression test covers a parent that
exits while its detached child ignores `SIGTERM`.
