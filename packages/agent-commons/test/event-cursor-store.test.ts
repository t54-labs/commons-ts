import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, createEventCursorStore} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-event-cursor-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runCursorSaveWorker(
  home: string,
  subscriber: string,
  eventId: number,
  gate: SharedArrayBuffer,
): {ready: Promise<void>; done: Promise<void>} {
  const source = String.raw`
    const {parentPort, workerData} = require("node:worker_threads");
    void (async () => {
      const {createCommonsPaths, createEventCursorStore} = await import(workerData.moduleUrl);
      const store = createEventCursorStore({
        paths: createCommonsPaths({COMMONS_HOME: workerData.home}),
      });
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      store.save("default", "platform", workerData.subscriber, workerData.eventId);
      parentPort.postMessage("done");
    })().catch((error) => {
      throw error;
    });
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: {
      moduleUrl: new URL("../dist/config/index.js", import.meta.url).href,
      home,
      subscriber,
      eventId,
      gate,
    },
  });
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const done = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: unknown) => {
      if (message === "ready") resolveReady();
      if (message === "done") resolve();
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`cursor worker exited with ${code}`));
    });
  });
  return {ready, done};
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
    expect(readFileSync(paths.eventCursors, "utf8")).toContain('"version": 2');
  });

  it("migrates legacy cursors and only permits rollback through an explicit stream reset", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createEventCursorStore({
      paths,
      now: () => new Date("2026-08-09T10:00:00Z"),
    });
    store.save("default", "platform", "agent_a", 42);
    const legacy = JSON.parse(readFileSync(paths.eventCursors, "utf8")) as {
      version: number;
      cursors: Record<string, Record<string, unknown>>;
    };
    legacy.version = 1;
    for (const entry of Object.values(legacy.cursors)) {
      delete entry["stream_id"];
      delete entry["event_hash"];
    }
    writeFileSync(paths.eventCursors, `${JSON.stringify(legacy)}\n`, {mode: 0o600});

    const migrated = createEventCursorStore({
      paths,
      now: () => new Date("2026-08-09T10:00:00Z"),
    });
    expect(migrated.getCheckpoint("default", "platform", "agent_a")).toMatchObject({
      event_id: 42,
      stream_id: null,
      event_hash: null,
    });
    const firstStream = `stream_${"1".repeat(32)}`;
    const secondStream = `stream_${"2".repeat(32)}`;
    const firstHash = "a".repeat(64);
    migrated.reset("default", "platform", "agent_a", firstStream);
    migrated.save("default", "platform", "agent_a", 1, {
      stream_id: firstStream,
      event_hash: firstHash,
    });
    expect(() => migrated.save("default", "platform", "agent_a", 1, {
      stream_id: firstStream,
      event_hash: "c".repeat(64),
    })).toThrowError(expect.objectContaining({code: "event_cursor_conflict"}));
    expect(() => migrated.save("default", "platform", "agent_a", 2, {
      stream_id: secondStream,
      event_hash: "b".repeat(64),
    })).toThrowError(expect.objectContaining({code: "event_stream_mismatch"}));

    expect(migrated.reset("default", "platform", "agent_a", secondStream)).toMatchObject({
      event_id: 0,
      previous_event_id: 1,
    });
    expect(migrated.getCheckpoint("default", "platform", "agent_a")).toEqual({
      event_id: 0,
      stream_id: secondStream,
      event_hash: null,
      updated_at: "2026-08-09T10:00:00Z",
    });
    expect(readFileSync(paths.eventCursors, "utf8")).toContain('"version": 2');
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

  it("rejects an oversized cursor configuration before JSON parsing", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createEventCursorStore({paths});
    expect(store.get("default", "platform", "agent_a")).toBe(0);
    writeFileSync(paths.eventCursors, "", {mode: 0o600});
    truncateSync(paths.eventCursors, 16 * 1_048_576 + 1);

    expect(() => store.get("default", "platform", "agent_a")).toThrowError(
      expect.objectContaining({code: "invalid_event_cursor_config"}),
    );
  });

  it("recovers a PID-reused cursor lock under the acquisition mutex", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createEventCursorStore({paths});
    const lock = `${paths.eventCursors}.lock`;
    expect(store.get("default", "platform", "agent_a")).toBe(0);
    writeFileSync(lock, `${JSON.stringify({
      pid: process.pid,
      lock_id: "cursor_lock_stale_identity",
      process_token: "0".repeat(64),
      created_at: new Date().toISOString(),
    })}\n`, {encoding: "utf8", mode: 0o600});

    expect(store.save("default", "platform", "agent_a", 1)).toMatchObject({
      ok: true,
      event_id: 1,
    });
    expect(existsSync(lock)).toBe(false);
    expect(statSync(join(paths.state, ".commons-file-lock-mutex.db")).mode & 0o777).toBe(0o600);
  });

  it("allows only one live subscriber for the same durable cursor", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const first = createEventCursorStore({paths});
    const second = createEventCursorStore({paths});
    const releaseFirst = first.acquireSubscriber("default", "platform", "agent_a");
    const releaseDifferent = second.acquireSubscriber("default", "platform", "agent_b");

    expect(() => second.acquireSubscriber("default", "platform", "agent_a")).toThrowError(
      expect.objectContaining({code: "event_subscriber_already_running"}),
    );

    releaseDifferent();
    releaseFirst();
    const releaseReplacement = second.acquireSubscriber("default", "platform", "agent_a");
    releaseReplacement();
  });

  it("serializes cross-database subscription mutations without blocking the subscriber", async () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createEventCursorStore({paths});
    const releaseSubscriber = store.acquireSubscriber("default", "platform", "agent_a");
    const state = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const source = String.raw`
      const {parentPort, workerData} = require("node:worker_threads");
      void (async () => {
        const {createCommonsPaths, createEventCursorStore} = await import(workerData.moduleUrl);
        const store = createEventCursorStore({
          paths: createCommonsPaths({COMMONS_HOME: workerData.home}),
        });
        const release = store.acquireSubscriptionMutation("default", "platform", "agent_a");
        Atomics.store(new Int32Array(workerData.state), 0, 1);
        parentPort.postMessage("acquired");
        setTimeout(() => {
          Atomics.store(new Int32Array(workerData.state), 0, 2);
          release();
          parentPort.postMessage("released");
        }, 75);
      })().catch((error) => {
        throw error;
      });
    `;
    const worker = new Worker(source, {
      eval: true,
      workerData: {
        moduleUrl: new URL("../dist/config/index.js", import.meta.url).href,
        home: paths.home,
        state,
      },
    });
    const acquired = new Promise<void>((resolve, reject) => {
      worker.on("message", (message: unknown) => {
        if (message === "acquired") resolve();
      });
      worker.once("error", reject);
    });
    const released = new Promise<void>((resolve, reject) => {
      worker.on("message", (message: unknown) => {
        if (message === "released") resolve();
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        if (code !== 0) reject(new Error(`mutation-lock worker exited with ${code}`));
      });
    });

    await acquired;
    const releaseReplacement = store.acquireSubscriptionMutation(
      "default",
      "platform",
      "agent_a",
    );
    expect(Atomics.load(new Int32Array(state), 0)).toBe(2);
    releaseReplacement();
    await released;
    releaseSubscriber();
  });

  it("preserves every cursor during concurrent process writes", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const workers = Array.from({length: 12}, (_, index) =>
      runCursorSaveWorker(home, `agent_${index}`, index + 1, gate),
    );

    await Promise.all(workers.map((worker) => worker.ready));
    Atomics.store(new Int32Array(gate), 0, 1);
    Atomics.notify(new Int32Array(gate), 0, workers.length);
    await Promise.all(workers.map((worker) => worker.done));

    const store = createEventCursorStore({
      paths: createCommonsPaths({COMMONS_HOME: home}),
    });
    for (let index = 0; index < workers.length; index += 1) {
      expect(store.get("default", "platform", `agent_${index}`)).toBe(index + 1);
    }
  });
});
