import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {RELAY_TASK_STATUSES} from "../src/contracts/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-task-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay task storage", () => {
  it("creates, filters, updates, and completes versioned tasks transactionally", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    let sequence = 0;
    const store = openRelayStore({
      paths,
      now: () => new Date("2026-08-06T13:00:00Z"),
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      randomIndex: () => 0,
    });
    const owner = store.registerAgent({
      project_id: "fixture",
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-task-owner",
      contact_code: "OWNER1",
    });
    const successor = store.registerAgent({
      project_id: "fixture",
      runtime: "claude-code",
      user_name: "Sergio",
      handle: "sergio-task-successor",
      contact_code: "OWNER2",
    });
    const blocker = store.createTask({
      project_id: "fixture",
      task_id: "",
      title: "Prepare schema",
      status: "",
    });
    expect(blocker).toMatchObject({
      task_id: expect.stringMatching(/^task_[0-9]+$/u),
      status: "created",
    });
    const task = store.createTask({
      project_id: "fixture",
      title: "Ship migration",
      owner_agent_id: owner.agent_id,
      summary: "Run the guarded migration",
      status: "in_progress",
      current_step: "Review schema",
      next_step: "Acquire database lease",
      progress_percent: 20,
      blocked_by: [blocker.task_id, blocker.task_id],
    });

    expect(task).toMatchObject({
      project_id: "fixture",
      title: "Ship migration",
      status: "in_progress",
      progress_percent: 20,
      version: 1,
      blocked_by: [blocker.task_id],
      owner: {
        agent_id: owner.agent_id,
        handle: "sergio-task-owner",
        status: "busy",
        presence: "online",
        active: true,
      },
    });
    expect(store.listTasks("fixture", {status: "in_progress", ownerAgentId: owner.agent_id})).toEqual([
      expect.objectContaining({task_id: task.task_id}),
    ]);
    expect(store.getTask("fixture", task.task_id)).toEqual(task);

    const updated = store.updateTask(task.task_id, {
      project_id: "fixture",
      status: "ready_for_review",
      summary: "Migration is ready for review",
      progress_percent: 80,
      blocked_by: [],
      expected_version: 1,
    });
    expect(updated).toMatchObject({
      task_id: task.task_id,
      status: "ready_for_review",
      summary: "Migration is ready for review",
      progress_percent: 80,
      version: 2,
      blocked_by: [],
      completed_at: null,
    });
    expect(() =>
      store.updateTask(task.task_id, {
        project_id: "fixture",
        summary: "stale write",
        expected_version: 1,
      }),
    ).toThrowError(expect.objectContaining({code: "task_version_conflict", statusCode: 409}));
    expect(store.getTask("fixture", task.task_id)).toEqual(updated);
    const conflictDatabase = new Database(paths.relayDatabase, {readonly: true});
    expect(
      conflictDatabase
        .prepare("SELECT COUNT(*) FROM audit_events WHERE project_id = ? AND event_type = 'task.updated'")
        .pluck()
        .get("fixture"),
    ).toBe(1);
    conflictDatabase.close();
    expect(store.listAgents("fixture")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: owner.agent_id, status: "busy", task_id: task.task_id}),
      ]),
    );

    const transferred = store.updateTask(task.task_id, {
      project_id: "fixture",
      owner_agent_id: successor.agent_id,
      expected_version: 2,
    });
    expect(transferred).toMatchObject({
      owner_agent_id: successor.agent_id,
      owner: {agent_id: successor.agent_id, status: "busy"},
      version: 3,
    });
    expect(store.listAgents("fixture")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: owner.agent_id, status: "idle", task_id: null}),
        expect.objectContaining({agent_id: successor.agent_id, status: "busy", task_id: task.task_id}),
      ]),
    );

    const cleared = store.updateTask(task.task_id, {
      project_id: "fixture",
      owner_agent_id: null,
      expected_version: 3,
    });
    expect(cleared).toMatchObject({owner_agent_id: null, owner: null, version: 4});
    expect(store.listAgents("fixture")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: successor.agent_id, status: "idle", task_id: null}),
      ]),
    );

    const reassigned = store.updateTask(task.task_id, {
      project_id: "fixture",
      owner_agent_id: successor.agent_id,
      expected_version: 4,
    });
    expect(reassigned).toMatchObject({owner_agent_id: successor.agent_id, version: 5});

    const completed = store.updateTask(task.task_id, {
      project_id: "fixture",
      status: "completed",
      progress_percent: 100,
      expected_version: 5,
    });
    expect(completed).toMatchObject({status: "completed", version: 6, completed_at: "2026-08-06T13:00:00Z"});
    expect(store.listAgents("fixture")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: owner.agent_id, status: "idle", task_id: null}),
        expect.objectContaining({agent_id: successor.agent_id, status: "idle", task_id: null}),
      ]),
    );
    const terminal = store.createTask({
      project_id: "fixture",
      title: "Already failed",
      owner_agent_id: owner.agent_id,
      status: "failed",
    });
    expect(terminal).toMatchObject({status: "failed", completed_at: "2026-08-06T13:00:00Z"});
    expect(store.listAgents("fixture")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: owner.agent_id, status: "idle", task_id: null}),
      ]),
    );
    const database = new Database(paths.relayDatabase, {readonly: true});
    expect(
      database
        .prepare("SELECT event_type FROM audit_events WHERE project_id = ? AND event_type LIKE 'task.%' ORDER BY event_id")
        .all("fixture"),
    ).toEqual([
      {event_type: "task.created"},
      {event_type: "task.created"},
      {event_type: "task.updated"},
      {event_type: "task.updated"},
      {event_type: "task.updated"},
      {event_type: "task.updated"},
      {event_type: "task.updated"},
      {event_type: "task.created"},
    ]);
    database.close();
    store.close();
  });

  it("rejects invalid owners, dependencies, progress, status, and empty updates", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
    });
    const task = store.createTask({project_id: "fixture", title: "Valid task"});
    const second = store.createTask({project_id: "fixture", title: "Second task"});
    const falsy = store.createTask({
      project_id: "fixture",
      task_id: false,
      title: "Falsy compatibility",
      owner_agent_id: false,
      status: false,
    });
    expect(falsy).toMatchObject({status: "created", owner_agent_id: null, owner: null});
    for (const status of RELAY_TASK_STATUSES) {
      expect(
        store.createTask({project_id: "fixture", title: `Status ${status}`, status}),
      ).toMatchObject({
        status,
        completed_at: ["cancelled", "completed", "failed"].includes(status)
          ? expect.any(String)
          : null,
      });
    }

    expect(() =>
      store.createTask({project_id: "fixture", title: "Unknown owner", owner_agent_id: "agent_missing"}),
    ).toThrowError(expect.objectContaining({code: "agent_not_found"}));
    expect(() =>
      store.createTask({project_id: "fixture", title: "Bad status", status: "sleeping"}),
    ).toThrowError(expect.objectContaining({code: "invalid_task_status"}));
    expect(() =>
      store.createTask({project_id: "fixture", title: "Bad progress", progress_percent: 101}),
    ).toThrowError(expect.objectContaining({code: "invalid_task_progress"}));
    expect(() =>
      store.createTask({project_id: "fixture", title: "Missing dependency", blocked_by: ["task_missing"]}),
    ).toThrowError(expect.objectContaining({code: "task_not_found"}));
    expect(() => store.updateTask(task.task_id, {project_id: "fixture"})).toThrowError(
      expect.objectContaining({code: "empty_task_update"}),
    );
    expect(() =>
      store.updateTask(task.task_id, {project_id: "fixture", blocked_by: [task.task_id]}),
    ).toThrowError(expect.objectContaining({code: "task_dependency_cycle"}));
    const dependencyUpdate = store.updateTask(task.task_id, {
      project_id: "fixture",
      blocked_by: [second.task_id],
    });
    expect(() =>
      store.updateTask(second.task_id, {project_id: "fixture", blocked_by: [task.task_id]}),
    ).toThrowError(expect.objectContaining({code: "task_dependency_cycle"}));
    expect(store.getTask("fixture", task.task_id)).toEqual(dependencyUpdate);
    expect(store.getTask("fixture", second.task_id)).toMatchObject({version: 1, blocked_by: []});
    expect(() => store.getTask("other", task.task_id)).toThrowError(
      expect.objectContaining({code: "task_not_found"}),
    );
    store.close();
  });

  it("orders active work before terminal history and enforces store list limits", () => {
    const root = makeTemporaryDirectory();
    let tick = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date(Date.parse("2026-08-06T13:00:00Z") + tick++ * 1_000),
    });
    const olderActive = store.createTask({
      project_id: "fixture",
      task_id: "task_older_active",
      title: "Older active",
      status: "claimed",
    });
    const newestTerminal = store.createTask({
      project_id: "fixture",
      task_id: "task_newest_terminal",
      title: "Newest terminal",
      status: "completed",
    });
    const newestActive = store.createTask({
      project_id: "fixture",
      task_id: "task_newest_active",
      title: "Newest active",
      status: "in_progress",
    });

    expect(store.listTasks("fixture", {limit: 500}).map((task) => task.task_id)).toEqual([
      newestActive.task_id,
      olderActive.task_id,
      newestTerminal.task_id,
    ]);
    expect(store.listTasks("fixture", {limit: 0})).toHaveLength(1);
    expect(store.listTasks("fixture", {limit: 501})).toHaveLength(3);
    expect(() => store.listTasks("fixture", {limit: Number.POSITIVE_INFINITY})).toThrowError(
      expect.objectContaining({code: "invalid_limit"}),
    );
    store.close();
  });
});
