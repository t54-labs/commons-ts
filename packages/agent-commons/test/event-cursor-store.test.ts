import {mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, createEventCursorStore} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-event-cursor-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("durable event cursor store", () => {
  it("isolates subscribers and persists monotonic cursors privately", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createEventCursorStore({
      paths,
      now: () => new Date("2026-08-05T22:40:00Z"),
    });

    expect(store.get("default", "platform", "agent_a")).toBe(0);
    expect(store.save("default", "platform", "agent_a", 42)).toEqual({
      ok: true,
      remote: "default",
      project: "platform",
      subscriber: "agent_a",
      event_id: 42,
      previous_event_id: 0,
      updated_at: "2026-08-05T22:40:00Z",
    });
    store.save("default", "platform", "agent_b", 7);
    expect(store.get("default", "platform", "agent_a")).toBe(42);
    expect(store.get("default", "platform", "agent_b")).toBe(7);
    expect(store.get("default", "another", "agent_a")).toBe(0);
    expect(statSync(paths.eventCursors).mode & 0o777).toBe(0o600);
    expect(readFileSync(paths.eventCursors, "utf8")).toContain('"version": 1');
  });

  it("rejects cursor rollback and invalid event ids", () => {
    const root = makeTemporaryDirectory();
    const store = createEventCursorStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
    });
    store.save("default", "platform", "agent_a", 42);

    expect(() => store.save("default", "platform", "agent_a", 41)).toThrowError(
      expect.objectContaining({code: "event_cursor_regression"}),
    );
    expect(() => store.save("default", "platform", "agent_a", -1)).toThrowError(
      expect.objectContaining({code: "invalid_event_cursor"}),
    );
  });
});
