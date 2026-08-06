# ADR 0017: Relay task state and optimistic updates

- Status: Accepted
- Date: 2026-08-06
- Milestone: M6.4

## Context

The Relay advertises `remote_tasks`, and the canonical coordination workflow
uses tasks to publish ownership, current work, blockers, and progress. The
initial TypeScript Relay migrated the task tables but did not expose task
storage, HTTP, client, or CLI operations. That made the capability report
incorrect and broke any Skill that followed the documented remote task flow.

## Decision

The TypeScript implementation preserves the Python 0.4 task contract across
all layers:

- `POST /v1/tasks`, `PATCH /v1/tasks/:taskId`, and the list/show GET routes;
- `RelayClient.createTask`, `updateTask`, `listTasks`, and `getTask`;
- `commons remote task create|update|list|show` with the Python argv, defaults,
  repeated `--blocked-by`, filters, and optimistic `--expected-version`;
- one SQLite transaction for each create or update, including dependencies,
  Agent task/presence changes, and audit emission.

Task versions start at one and increment on every successful update. An
`expected_version` mismatch is a policy denial with HTTP 409 and leaves the
task, dependency rows, Agent state, and audit log unchanged. Task and owner
lookups are always project-scoped. List queries preserve Python ordering:
non-terminal work first, then newest `updated_at`, with a server limit of 500.

The Relay returns the owner presence snapshot and the sorted `blocked_by` task
IDs with every task record. Batched owner and dependency reads avoid an N+1
query pattern for task lists.

The TypeScript Relay intentionally corrects three Python 0.4 task-state defects:

1. transferring or clearing ownership releases the previous Agent when it still
   points at that task;
2. creating a terminal task leaves its owner idle with no current task;
3. dependency updates reject transitive cycles, not only direct self-blocking.

These corrections change only inconsistent Agent/task projections and invalid
dependency graphs. The task wire shape, status vocabulary, versions, valid
updates, and mixed-client commands remain compatible.

## Compatibility evidence

- direct SQLite tests cover transactions, validation, dependencies, owner
  state, version conflicts, terminal transitions, and audit rows;
- real Relay HTTP tests exercise the TypeScript CLI and server together;
- the process matrix exercises Python CLI to Python Relay, Python CLI to
  TypeScript Relay, TypeScript CLI to Python Relay, and TypeScript CLI to
  TypeScript Relay.
