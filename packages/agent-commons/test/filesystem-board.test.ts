import {mkdtempSync, readFileSync, readdirSync, rmSync, statSync} from "node:fs";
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
});
