import {existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createFilesystemBoard} from "../src/board/index.js";
import {createCommonsPaths} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-board-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("filesystem Board", () => {
  it("publishes atomic snapshots and append-only audit events", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const board = createFilesystemBoard({paths, processId: 77});

    board.publishAgent({status: "online", agent_id: "agent_fixture"});
    board.publishTask({title: "Build API", task_id: "task_fixture"});
    board.publishStatus({version: "0.5.0-alpha.0", agents: []});
    board.publishAuditEvent({event_id: 1, payload: {z: 2, a: 1}});
    board.publishAuditEvent({event_id: 2, payload: {message: "工作"}});

    expect(JSON.parse(readFileSync(join(paths.board, "agents", "agent_fixture.json"), "utf8"))).toEqual({
      agent_id: "agent_fixture",
      status: "online",
    });
    expect(JSON.parse(readFileSync(join(paths.board, "tasks", "task_fixture.json"), "utf8"))).toEqual({
      task_id: "task_fixture",
      title: "Build API",
    });
    const lines = readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as unknown);
    expect(lines).toEqual([
      {event_id: 1, payload: {a: 1, z: 2}},
      {event_id: 2, payload: {message: "工作"}},
    ]);
    expect(readdirSync(join(paths.board, "agents"))).toEqual(["agent_fixture.json"]);
    expect(statSync(paths.board).mode & 0o777).toBe(0o700);
  });

  it("replaces a complete Board snapshot deterministically", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const board = createFilesystemBoard({paths, processId: 88});
    board.publishAgent({agent_id: "agent_stale", status: "offline"});
    board.publishMessage({
      message_id: "msg_stale",
      recipient_agent_id: "agent_stale",
      body: "Stale after restore",
    });
    board.publishAuditEvent({event_id: 999, event_type: "stale"});
    const snapshot = {
      agents: [{agent_id: "agent_fixture", status: "busy"}],
      tasks: [{task_id: "task_fixture", title: "Recover the Board"}],
      plans: [{plan_id: "plan_fixture", task_id: "task_fixture", version: 1}],
      messages: [
        {
          message_id: "msg_fixture",
          recipient_agent_id: "agent_fixture",
          body: "Recovered after restart",
        },
      ],
      leases: [{lease_id: "lease_fixture", resource_id: "env:fixture", state: "active"}],
      auditEvents: [
        {event_id: 1, event_type: "task.created", payload: {task_id: "task_fixture"}},
      ],
      status: {version: "0.5.0-alpha.0", agents: [{agent_id: "agent_fixture"}]},
    };

    board.synchronize(snapshot);
    board.synchronize(snapshot);

    expect(
      JSON.parse(readFileSync(join(paths.board, "agents", "agent_fixture.json"), "utf8")),
    ).toEqual({agent_id: "agent_fixture", status: "busy"});
    expect(
      JSON.parse(
        readFileSync(
          join(paths.board, "inbox", "agent_fixture", "msg_fixture.json"),
          "utf8",
        ),
      ),
    ).toMatchObject({message_id: "msg_fixture", body: "Recovered after restart"});
    expect(readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8")).toBe(
      '{"event_id":1,"event_type":"task.created","payload":{"task_id":"task_fixture"}}\n',
    );
    expect(existsSync(join(paths.board, "agents", "agent_stale.json"))).toBe(false);
    expect(existsSync(join(paths.board, "messages", "msg_stale.json"))).toBe(false);
    expect(existsSync(join(paths.board, "inbox", "agent_stale", "msg_stale.json"))).toBe(false);
    expect(() => board.publishAgent({agent_id: "../escape"})).toThrow("unsafe agent_id");
  });
});
