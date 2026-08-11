import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-agent-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay Agent identity and presence", () => {
  it("prefers an exact Project id over an older exact display-name match", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({paths, requireUserPrefix: false});
    const database = new Database(paths.relayDatabase);
    const insertProject = database.prepare(
      `INSERT INTO projects(project_id, display_name, created_at, updated_at, last_activity_at)
       VALUES(?, ?, ?, ?, ?)`,
    );
    insertProject.run(
      "old",
      "target",
      "2026-08-10T10:00:00Z",
      "2026-08-10T10:00:00Z",
      "2026-08-10T10:00:00Z",
    );
    insertProject.run(
      "target",
      "Target Project",
      "2026-08-10T11:00:00Z",
      "2026-08-10T11:00:00Z",
      "2026-08-10T11:00:00Z",
    );

    const agent = store.registerAgent({
      project_id: " target ",
      agent_id: "exact-id-agent",
      runtime: "codex",
      contact_code: "EXACT1",
    });
    expect(agent.project_id).toBe("target");
    expect(
      store.createTask({
        project_id: "target",
        title: "Exact id task",
        owner_agent_id: agent.agent_id,
      }),
    ).toMatchObject({project_id: "target"});
    expect(
      store.acquireLease({
        project_id: "target",
        resource_id: "path:exact-id",
        holder_agent_id: agent.agent_id,
      }),
    ).toMatchObject({project_id: "target"});
    expect(store.status("target")).toMatchObject({project_id: "target", agents: 1});
    expect(store.status("Target Project")).toMatchObject({project_id: "target", agents: 1});
    expect(
      database.prepare("SELECT project_id, display_name FROM projects ORDER BY created_at").all(),
    ).toEqual([
      expect.objectContaining({project_id: "old", display_name: "target"}),
      expect.objectContaining({project_id: "target", display_name: "Target Project"}),
    ]);
    database.close();
    store.close();
  });

  it("reuses canonical Project ids for registration and task mutations without merging legacy duplicates", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    let id = 0;
    const store = openRelayStore({
      paths,
      requireUserPrefix: false,
      makeId: (prefix) => `${prefix}_${String(++id).padStart(16, "0")}`,
    });

    const first = store.registerAgent({
      project_id: " commons-team ",
      agent_id: "first",
      runtime: "codex",
      contact_code: "FIRST1",
    });
    expect(first.project_id).toBe("commons-team");

    const database = new Database(paths.relayDatabase);
    database
      .prepare(
        `INSERT INTO projects(project_id, display_name, created_at, updated_at, last_activity_at)
         VALUES(?, ?, ?, ?, ?)`,
      )
      .run(
        "Commons_Team",
        "Later Duplicate",
        "9999-12-31T23:59:59Z",
        "9999-12-31T23:59:59Z",
        "9999-12-31T23:59:59Z",
      );

    const second = store.registerAgent({
      project_id: "  COMMONS---TEAM  ",
      agent_id: "second",
      runtime: "claude-code",
      contact_code: "SECOND2",
    });
    const task = store.createTask({
      project_id: " commons_team ",
      title: "Use the existing Project",
      owner_agent_id: second.agent_id,
    });

    expect(second.project_id).toBe("commons-team");
    expect(task.project_id).toBe("commons-team");
    expect(store.listAgents("Commons   Team").map((agent) => agent.agent_id).toSorted()).toEqual([
      "first",
      "second",
    ]);
    expect(store.status("commons___team")).toMatchObject({
      project_id: "commons-team",
      agents: 2,
    });
    expect(store.consoleProjectSummary(" COMMONS TEAM ").project_id).toBe("commons-team");
    expect(
      database.prepare("SELECT project_id FROM projects ORDER BY created_at").pluck().all(),
    ).toEqual(["commons-team", "Commons_Team"]);
    database.close();
    store.close();
  });

  it("registers an attributed Agent and preserves identity on re-registration", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const timestamps = [
      new Date("2026-08-05T20:59:58Z"),
      new Date("2026-08-05T20:59:59Z"),
      new Date("2026-08-05T21:00:00Z"),
      new Date("2026-08-05T21:00:01Z"),
      new Date("2026-08-05T21:05:00Z"),
      new Date("2026-08-05T21:05:01Z"),
      new Date("2026-08-05T21:05:02Z"),
    ];
    const store = openRelayStore({
      paths,
      now: () => timestamps.shift() ?? new Date("2026-08-05T21:05:02Z"),
      makeId: (prefix) => `${prefix}_1111111111111111`,
      randomIndex: () => 0,
    });

    expect(
      store.registerAgent({
        project_id: "platform-api",
        runtime: "codex",
        handle: "@sergio-api",
        user_name: "Sergio",
        name: "api",
        host: "Sergio Mac",
        workspace: "commons-ts",
      }),
    ).toEqual({
      project_id: "platform-api",
      agent_id: "agent_1111111111111111",
      handle: "sergio-api",
      contact_code: "222222",
      name: "Sergio-api",
      user_name: "Sergio",
      user_slug: "sergio",
      runtime: "codex",
      host: "Sergio Mac",
      workspace: "commons-ts",
      task_id: null,
      status: "online",
      registered_at: "2026-08-05T21:00:00Z",
      heartbeat_at: "2026-08-05T21:00:00Z",
    });
    expect(
      store.registerAgent({
        project_id: "platform-api",
        agent_id: "agent_1111111111111111",
        runtime: "codex",
        handle: "sergio-api",
      }),
    ).toMatchObject({
      agent_id: "agent_1111111111111111",
      user_name: "Sergio",
      user_slug: "sergio",
      contact_code: "222222",
      registered_at: "2026-08-05T21:00:00Z",
      heartbeat_at: "2026-08-05T21:05:00Z",
    });
    expect(store.listAgents("platform-api")).toEqual([
      expect.objectContaining({
        agent_id: "agent_1111111111111111",
        presence: "online",
        active: true,
        last_seen_seconds: 2,
      }),
    ]);
    expect(store.status("platform-api")).toMatchObject({
      ok: true,
      service: "commons-relay",
      protocol_version: 1,
      project_id: "platform-api",
      agents: 1,
      active_leases: 0,
      features: {fenced_renewal: true, remote_tasks: true},
    });
    const database = new Database(paths.relayDatabase, {readonly: true});
    expect(database.prepare("SELECT display_name FROM projects").pluck().get()).toBe("Platform Api");
    expect(
      database.prepare("SELECT event_type, actor_agent_id FROM audit_events ORDER BY event_id").all(),
    ).toEqual([
      {event_type: "agent.registered", actor_agent_id: "agent_1111111111111111"},
      {event_type: "agent.registered", actor_agent_id: "agent_1111111111111111"},
    ]);
    database.close();
    store.close();
  });

  it("requires human attribution and a matching prefixed handle", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      makeId: (prefix) => `${prefix}_1111111111111111`,
    });

    expect(() =>
      store.registerAgent({project_id: "fixture", runtime: "codex", handle: "anonymous"}),
    ).toThrowError(expect.objectContaining({code: "user_name_required"}));
    expect(() =>
      store.registerAgent({
        project_id: "fixture",
        runtime: "codex",
        user_name: "Sergio",
        handle: "anonymous",
      }),
    ).toThrowError(expect.objectContaining({code: "agent_handle_user_prefix_required"}));
    store.close();
  });

  it("accepts a legacy registration only when the rollout policy disables user prefixes", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      requireUserPrefix: false,
    });

    expect(
      store.registerAgent({
        project_id: "identity-rollout",
        agent_id: "legacy-client",
        runtime: "codex",
        handle: "codex-legacy-client",
        name: "Legacy Client",
      }),
    ).toMatchObject({
      handle: "codex-legacy-client",
      name: "Legacy Client",
      user_name: null,
      user_slug: null,
    });
    expect(
      store.registerAgent({
        project_id: "identity-rollout",
        agent_id: "attributed-client",
        runtime: "codex",
        handle: "sergio-codex-client",
        name: "client",
        user_name: "Sergio",
      }),
    ).toMatchObject({
      handle: "sergio-codex-client",
      name: "Sergio-client",
      user_name: "Sergio",
      user_slug: "sergio",
    });
    store.close();
  });

  it("never persists a literal automatic runtime from direct Relay input", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      makeId: (prefix) => `${prefix}_1111111111111111`,
      randomIndex: () => 0,
    });

    expect(
      store.registerAgent({
        project_id: "fixture",
        runtime: "auto",
        user_name: "Sergio",
        handle: "sergio-fallback",
      }),
    ).toMatchObject({runtime: "custom"});
    expect(store.listAgents("fixture")).toEqual([
      expect.objectContaining({runtime: "custom"}),
    ]);
    store.close();
  });

  it("returns suggestions for a conflicting handle and rejects an owner change", () => {
    const root = makeTemporaryDirectory();
    let id = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      makeId: (prefix) => `${prefix}_${String(++id).padStart(16, "0")}`,
      randomIndex: () => id,
    });
    const first = store.registerAgent({
      project_id: "fixture",
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-api",
    });

    expect(() =>
      store.registerAgent({
        project_id: "fixture",
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-api",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "agent_handle_conflict",
        statusCode: 409,
        details: expect.objectContaining({suggested_handles: ["sergio-api-2", "sergio-api-3", "sergio-api-4"]}),
      }),
    );
    expect(() =>
      store.registerAgent({
        project_id: "fixture",
        agent_id: first.agent_id,
        runtime: "codex",
        user_name: "Alice",
        handle: "alice-api",
      }),
    ).toThrowError(expect.objectContaining({code: "agent_user_identity_conflict"}));
    store.close();
  });

  it("updates valid presence and rejects invalid or unknown heartbeats", () => {
    const root = makeTemporaryDirectory();
    const timestamps = [
      new Date("2026-08-05T21:09:58Z"),
      new Date("2026-08-05T21:09:59Z"),
      new Date("2026-08-05T21:10:00Z"),
      new Date("2026-08-05T21:10:01Z"),
      new Date("2026-08-05T21:11:00Z"),
      new Date("2026-08-05T21:11:01Z"),
      new Date("2026-08-05T21:11:02Z"),
    ];
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => timestamps.shift() ?? new Date("2026-08-05T21:11:03Z"),
      makeId: (prefix) => `${prefix}_1111111111111111`,
      randomIndex: () => 0,
    });
    const agent = store.registerAgent({
      project_id: "fixture",
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-api",
    });

    expect(
      store.heartbeatAgent({project_id: "fixture", agent_id: agent.agent_id, status: "busy"}),
    ).toMatchObject({status: "busy", presence: "online", active: true});
    expect(() =>
      store.heartbeatAgent({project_id: "fixture", agent_id: agent.agent_id, status: "sleeping"}),
    ).toThrowError(expect.objectContaining({code: "invalid_agent_status"}));
    expect(() =>
      store.heartbeatAgent({project_id: "fixture", agent_id: "agent_missing", status: "online"}),
    ).toThrowError(expect.objectContaining({code: "agent_not_found"}));
    store.close();
  });

  it("expires activity after 30 minutes and refreshes it from task evidence", () => {
    const root = makeTemporaryDirectory();
    let clock = new Date("2026-08-08T12:00:00Z");
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => clock,
      nowSeconds: () => clock.getTime() / 1_000,
      requireUserPrefix: false,
    });
    store.registerAgent({project_id: "activity", agent_id: "worker", runtime: "codex"});

    clock = new Date("2026-08-08T12:31:00Z");
    expect(store.listAgents("activity")[0]).toMatchObject({
      active: false,
      presence: "offline",
    });

    store.createTask({
      project_id: "activity",
      title: "Refresh activity through task creation",
      owner_agent_id: "worker",
      status: "in_progress",
    });
    expect(store.listAgents("activity")[0]).toMatchObject({
      active: true,
      presence: "online",
    });

    clock = new Date("2026-08-08T12:51:00Z");
    expect(store.listAgents("activity")[0]).toMatchObject({
      active: true,
      presence: "idle",
    });
    expect(
      store.heartbeatAgent({project_id: "activity", agent_id: "worker", status: "offline"}),
    ).toMatchObject({active: false, presence: "offline"});
    store.close();
  });
});
