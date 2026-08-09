# Local coordination application test boundary

This document records the Milestone 5 exit evidence. It distinguishes the
completed local application API from top-level process and packaging behavior
owned by later milestones.

## Golden path

`packages/agent-commons/test/local-golden-path.test.ts` exercises one continuous
stateful scenario rather than isolated feature fixtures:

1. Configure one human owner and register attributed Codex, Claude Code, and
   Cline Agents.
2. Create, block, resume, and complete an owned task.
3. Publish two versioned plans and inspect their diff.
4. Send, read, reply to, acknowledge, and archive a direct message.
5. Freeze a broadcast audience, exclude offline and later Agents, and complete
   per-Agent receipts.
6. Request and publish task context without treating message content as trusted
   instructions.
7. Attach safe and secret-bearing evidence, enforce redaction and visibility,
   and read the content-addressed artifact back.
8. Resolve a resource alias, acquire and renew a lease, record contention,
   coordinate release, and transfer ownership to a successor fencing epoch.
9. Reject recipient mismatch, lease conflict, holder mismatch, and stale-epoch
   operations without corrupting the final state.
10. Query task and canonical resource timelines, verify the complete audit hash
    chain, render deterministic reports, reconcile the Board, and prove that no
    outbox event remains pending.

## Negative policy matrix

| Boundary | Required behavior | Primary evidence |
| --- | --- | --- |
| Human attribution | Registration fails until an explicit owner exists; names are prefixed exactly once | `config-identity.test.ts`, `cli-agent.test.ts`, `local-golden-path.test.ts` |
| Agent lifecycle | Unknown heartbeat is rejected without an audit write | `local-agent.test.ts` |
| Task and plan identity | Unknown tasks and plan versions fail with stable errors | `cli-local-task.test.ts`, `cli-local-plan.test.ts` |
| Untrusted messages | Reads are marked untrusted and secrets are redacted | `cli-local-message.test.ts`, `redaction.test.ts`, `local-golden-path.test.ts` |
| Frozen audience | Sender, offline, stale, and later Agents cannot acknowledge a broadcast | `local-message-receipt.test.ts`, `local-golden-path.test.ts` |
| Inbox pagination | Invalid cursor, cursor/before combination, caps, and completeness are explicit | `local-message-pagination.test.ts`, `cli-local-message.test.ts` |
| Context input | Missing or unreadable summary files fail without publishing partial context | `cli-local-context.test.ts` |
| Resource identity | Invalid IDs and parent traversal are rejected; aliases cannot bypass existing lease history | `resource.test.ts`, `local-resource-lease.test.ts` |
| Lease conflict | A denied acquisition persists one denial audit and exposes safe coordination actions | `local-resource-lease.test.ts`, `cli-local-resource-lease.test.ts`, `local-golden-path.test.ts` |
| Lease authorization | Wrong holder, stale fencing epoch, inactive renewal, authoritative read-time expiry, and missing force-release reason fail closed | `local-resource-lease.test.ts`, `cli-local-resource-lease.test.ts`, `local-process-matrix.test.ts` |
| Canonical timeline | Alias, canonical, and case variants produce one resource audit timeline | `local-audit.test.ts`, `local-golden-path.test.ts` |
| Artifact containment | Traversal, symlink source, symlink destination, missing source, collision, and failed persistence are rejected | `cli-local-artifact.test.ts`, `local-artifact.test.ts` |
| Audit integrity | Payload, predecessor, and event hash tampering are detected and block delivery acknowledgement | `local-audit.test.ts`, `local-outbox-watch.test.ts` |
| Board containment | Unsafe IDs cannot escape the Board; stale snapshot files are removed | `filesystem-board.test.ts` |
| Crash recovery | A committed event survives Board failure, restart, retry, and concurrent writers without duplication or cursor leap | `local-outbox-watch.test.ts`, `local-process-matrix.test.ts` |
| Mixed runtime | Python 0.4 and TypeScript alternate writes against one SQLite database and Board | `local-process-matrix.test.ts` |

## What this gate proves

- Every Milestone 5 capability is reachable through `LocalCoordinator` and
  durable storage.
- SQLite, filesystem Board, audit, outbox, and fencing invariants survive one
  integrated workflow.
- Python 0.4 can read and extend state touched by TypeScript.
- Policy denials remain distinguishable from ordinary Commons errors.

## What this gate does not prove

- Top-level `init`, `status`, `watch`, Board, daemon, or wrapper process UX.
- Child-process signal forwarding and cleanup.
- Skill installation, runtime adapters, or clean npm installation.
- Remote task/audit APIs, Relay operational hardening, or Console behavior.
- Production cutover, package publication, or supported-platform claims.

Those boundaries remain explicit Milestone 6 and later work. Passing this gate
must not be presented as permission to publish npm, deploy a Relay, or replace
the Python production installation.

## Required commands

```bash
npm run check
COMMONS_PYTHON_CLI=/path/to/agent-commons-0.4.0-venv/bin/commons \
COMMONS_PYTHON_BIN=/path/to/agent-commons-0.4.0-venv/bin/python \
  npm run test:package:install --workspace agent-commons
COMMONS_PYTHON_CLI=/path/to/agent-commons-0.4.0-venv/bin/commons \
COMMONS_PYTHON_BIN=/path/to/agent-commons-0.4.0-venv/bin/python \
  npm run test:compat:python --workspace agent-commons
npm_config_prefix=/usr/local node /usr/local/lib/node_modules/npm/bin/npx-cli.js -y npm@11.19.0 audit --audit-level=high
```
