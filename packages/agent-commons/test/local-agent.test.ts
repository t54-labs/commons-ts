import Database from "better-sqlite3";
import {mkdtempSync, readFileSync, realpathSync, rmSync} from "node:fs";
import {mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, createIdentityProfileStore} from "../src/config/index.js";
import {createFilesystemBoard} from "../src/board/index.js";
import {hashAuditEvent} from "../src/core/index.js";
import {createLocalCoordinator} from "../src/local/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-agent-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local Agent coordination", () => {
  it("registers, heartbeats, and unregisters with atomic audit evidence", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(join(workspace, ".git"), {recursive: true});
    const canonicalWorkspace = realpathSync.native(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const store = openLocalStore({paths});
    const timestamps = [
      new Date("2026-08-05T20:20:00Z"),
      new Date("2026-08-05T20:20:01Z"),
      new Date("2026-08-05T20:21:00Z"),
      new Date("2026-08-05T20:21:01Z"),
      new Date("2026-08-05T20:22:00Z"),
      new Date("2026-08-05T20:22:01Z"),
    ];
    const ids: Record<string, string> = {
      agent: "agent_1111111111111111",
      task: "task_2222222222222222",
    };
    const coordinator = createLocalCoordinator({
      store,
      identity,
      board: createFilesystemBoard({paths}),
      version: "0.5.0-alpha.0",
      system: {
        cwd: () => workspace,
        hostname: () => "fixture-host",
        pid: () => 42,
        now: () => timestamps.shift() ?? new Date("2026-08-05T20:30:00Z"),
        makeId: (prefix) => ids[prefix] ?? `${prefix}_3333333333333333`,
      },
    });

    expect(
      coordinator.registerAgent({runtime: "codex", name: "api", task: "Build the API"}),
    ).toEqual({
      agent_id: "agent_1111111111111111",
      task_id: "task_2222222222222222",
      runtime: "codex",
      workspace: canonicalWorkspace,
      name: "Sergio-api",
      user_name: "Sergio",
      user_slug: "sergio",
    });
    expect(coordinator.listAgents()).toEqual([
      expect.objectContaining({
        agent_id: "agent_1111111111111111",
        name: "Sergio-api",
        runtime: "codex",
        host: "fixture-host",
        pid: 42,
        workspace: canonicalWorkspace,
        repo: canonicalWorkspace,
        task_id: "task_2222222222222222",
        status: "online",
        registered_at: "2026-08-05T20:20:00Z",
        heartbeat_at: "2026-08-05T20:20:00Z",
      }),
    ]);

    expect(coordinator.heartbeatAgent("agent_1111111111111111", "busy")).toEqual({
      ok: true,
      agent_id: "agent_1111111111111111",
      heartbeat_at: "2026-08-05T20:21:00Z",
    });
    expect(coordinator.showAgent("agent_1111111111111111")).toMatchObject({
      status: "busy",
      heartbeat_at: "2026-08-05T20:21:00Z",
    });
    expect(coordinator.unregisterAgent("agent_1111111111111111")).toEqual({
      ok: true,
      agent_id: "agent_1111111111111111",
      status: "offline",
    });

    const database = new Database(paths.localDatabase, {readonly: true});
    const audit = database
      .prepare("SELECT * FROM audit_events ORDER BY event_id")
      .all() as Array<Record<string, unknown>>;
    expect(audit).toHaveLength(3);
    expect(audit[0]).toMatchObject({
      event_type: "agent.registered",
      actor_agent_id: "agent_1111111111111111",
      task_id: "task_2222222222222222",
      prev_hash: "0".repeat(64),
      created_at: "2026-08-05T20:20:01Z",
    });
    const registrationPayload = {
      agent_id: "agent_1111111111111111",
      runtime: "codex",
      workspace: canonicalWorkspace,
    };
    expect(audit[0]?.["payload"]).toBe(JSON.stringify(registrationPayload));
    expect(audit[0]?.["event_hash"]).toBe(
      hashAuditEvent(
        "0".repeat(64),
        "agent.registered",
        registrationPayload,
        "2026-08-05T20:20:01Z",
      ),
    );
    expect(database.prepare("SELECT COUNT(*) FROM event_outbox").pluck().get()).toBe(3);
    expect(database.prepare("SELECT status FROM tasks").pluck().get()).toBe("claimed");
    database.close();
    expect(
      JSON.parse(
        readFileSync(join(paths.board, "agents", "agent_1111111111111111.json"), "utf8"),
      ),
    ).toMatchObject({status: "offline"});
    expect(
      JSON.parse(
        readFileSync(join(paths.board, "tasks", "task_2222222222222222.json"), "utf8"),
      ),
    ).toMatchObject({status: "claimed"});
    expect(JSON.parse(readFileSync(join(paths.board, "status.json"), "utf8"))).toMatchObject({
      version: "0.5.0-alpha.0",
      agents: [expect.objectContaining({status: "offline"})],
    });
    expect(readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8").trim().split("\n")).toHaveLength(3);
    store.close();
  });

  it("rejects a heartbeat for an unknown Agent without appending audit", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openLocalStore({paths});
    const coordinator = createLocalCoordinator({
      store,
      identity: createIdentityProfileStore({paths}),
    });

    expect(() => coordinator.heartbeatAgent("agent_missing", "busy")).toThrowError(
      "unknown agent: agent_missing",
    );
    const database = new Database(paths.localDatabase, {readonly: true});
    expect(database.prepare("SELECT COUNT(*) FROM audit_events").pluck().get()).toBe(0);
    database.close();
    store.close();
  });
});
