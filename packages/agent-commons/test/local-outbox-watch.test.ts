import Database from "better-sqlite3";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createFilesystemBoard, type FilesystemBoard} from "../src/board/index.js";
import {createCommonsPaths, createIdentityProfileStore} from "../src/config/index.js";
import {createLocalCoordinator} from "../src/local/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-outbox-watch-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function nextWithin<T>(iterator: AsyncIterator<T>, timeoutMs = 1_000): Promise<IteratorResult<T>> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timeout = setTimeout(() => reject(new Error("timed out waiting for local watch")), timeoutMs);
      }),
    ]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local outbox reconciliation and watch", () => {
  it("requires a Board and keeps a corrupt audit event pending", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const identity = createIdentityProfileStore({paths});
    const store = openLocalStore({paths});
    const coordinator = createLocalCoordinator({store, identity});
    coordinator.createTask("Preserve corrupt evidence");

    expect(() => coordinator.reconcileBoard()).toThrowError(
      expect.objectContaining({code: "board_unavailable"}),
    );
    const database = new Database(paths.localDatabase);
    database.prepare("UPDATE audit_events SET payload = ? WHERE event_id = 1").run("not-json");
    database.close();

    const withBoard = createLocalCoordinator({
      store,
      identity,
      board: createFilesystemBoard({paths}),
    });
    expect(() => withBoard.reconcileBoard()).toThrowError(
      expect.objectContaining({code: "invalid_audit_payload"}),
    );
    const validTamperDatabase = new Database(paths.localDatabase);
    validTamperDatabase
      .prepare("UPDATE audit_events SET payload = ? WHERE event_id = 1")
      .run('{"title":"changed"}');
    validTamperDatabase.close();
    expect(() => withBoard.reconcileBoard()).toThrowError(
      expect.objectContaining({code: "audit_integrity_failed"}),
    );
    const pendingDatabase = new Database(paths.localDatabase, {readonly: true});
    expect(
      pendingDatabase.prepare("SELECT delivered_at FROM event_outbox WHERE event_id = 1").pluck().get(),
    ).toBeNull();
    pendingDatabase.close();
    store.close();
  });

  it("recovers a committed event after Board publication fails and stays idempotent", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const realBoard = createFilesystemBoard({paths});
    const failingBoard: FilesystemBoard = {
      ...realBoard,
      synchronize: () => {
        throw new Error("simulated Board write failure");
      },
    };
    const firstStore = openLocalStore({paths});
    const firstCoordinator = createLocalCoordinator({
      store: firstStore,
      identity,
      board: failingBoard,
      system: {
        cwd: () => root,
        hostname: () => "fixture-host",
        pid: () => 41,
        now: () => new Date("2026-08-06T08:00:00Z"),
        makeId: () => "agent_1111111111111111",
      },
    });

    expect(() => firstCoordinator.registerAgent({runtime: "codex", name: "recover"})).toThrow(
      "simulated Board write failure",
    );
    firstStore.close();

    const pendingDatabase = new Database(paths.localDatabase, {readonly: true});
    expect(
      pendingDatabase
        .prepare("SELECT event_id, delivered_at FROM event_outbox ORDER BY event_id")
        .all(),
    ).toEqual([{event_id: 1, delivered_at: null}]);
    pendingDatabase.close();

    const recoveredStore = openLocalStore({paths});
    const recoveredCoordinator = createLocalCoordinator({
      store: recoveredStore,
      identity,
      board: realBoard,
      version: "0.5.0-alpha.0",
    });
    expect(recoveredCoordinator.reconcileBoard()).toEqual({
      ok: true,
      board: paths.board,
      cursor: 1,
      pending_before: 1,
      delivered: 1,
      agents: 1,
      tasks: 0,
      plans: 0,
      messages: 0,
      leases: 0,
      audit_events: 1,
    });
    expect(recoveredCoordinator.reconcileBoard()).toMatchObject({
      cursor: 1,
      pending_before: 0,
      delivered: 0,
    });
    expect(
      JSON.parse(
        readFileSync(join(paths.board, "agents", "agent_1111111111111111.json"), "utf8"),
      ),
    ).toMatchObject({agent_id: "agent_1111111111111111", status: "online"});
    expect(readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8").trim().split("\n"))
      .toHaveLength(1);

    const deliveredDatabase = new Database(paths.localDatabase, {readonly: true});
    expect(
      deliveredDatabase.prepare("SELECT delivered_at IS NOT NULL FROM event_outbox").pluck().get(),
    ).toBe(1);
    deliveredDatabase.close();
    recoveredStore.close();
  });

  it("serializes reconciliation and leaves an event committed afterward pending", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const identity = createIdentityProfileStore({paths});
    const writerStore = openLocalStore({
      paths,
      makeId: () => "task_1111111111111111",
    });
    const writer = createLocalCoordinator({store: writerStore, identity});
    writer.createTask("First task");

    const concurrentStore = openLocalStore({
      paths,
      makeId: () => "task_2222222222222222",
    });
    const concurrent = createLocalCoordinator({store: concurrentStore, identity});
    const realBoard = createFilesystemBoard({paths});
    let checkedWriterLock = false;
    const interceptingBoard: FilesystemBoard = {
      ...realBoard,
      synchronize: (snapshot) => {
        if (!checkedWriterLock) {
          checkedWriterLock = true;
          const competingDatabase = new Database(paths.localDatabase, {timeout: 0});
          competingDatabase.pragma("busy_timeout = 0");
          expect(() =>
            competingDatabase
              .prepare("UPDATE schema_meta SET value = value WHERE key = 'schema_version'")
              .run(),
          ).toThrowError(expect.objectContaining({code: "SQLITE_BUSY"}));
          competingDatabase.close();
        }
        realBoard.synchronize(snapshot);
      },
    };
    const readerStore = openLocalStore({paths});
    const reader = createLocalCoordinator({store: readerStore, identity, board: interceptingBoard});

    expect(reader.reconcileBoard()).toMatchObject({cursor: 1, pending_before: 1, delivered: 1});
    concurrent.createTask("Second task");
    const afterFirst = new Database(paths.localDatabase, {readonly: true});
    expect(
      afterFirst
        .prepare("SELECT event_id FROM event_outbox WHERE delivered_at IS NULL ORDER BY event_id")
        .pluck()
        .all(),
    ).toEqual([2]);
    afterFirst.close();
    expect(existsSync(join(paths.board, "tasks", "task_2222222222222222.json"))).toBe(false);

    expect(reader.reconcileBoard()).toMatchObject({cursor: 2, pending_before: 1, delivered: 1});
    expect(
      JSON.parse(
        readFileSync(join(paths.board, "tasks", "task_2222222222222222.json"), "utf8"),
      ),
    ).toMatchObject({title: "Second task"});

    readerStore.close();
    concurrentStore.close();
    writerStore.close();
  });

  it("watches durable cursors, periodically repairs the Board, and stops on abort", async () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const identity = createIdentityProfileStore({paths});
    const watchedStore = openLocalStore({paths});
    const watched = createLocalCoordinator({
      store: watchedStore,
      identity,
      board: createFilesystemBoard({paths}),
      version: "0.5.0-alpha.0",
    });
    const controller = new AbortController();
    const iterator = watched
      .watch({intervalMs: 5, reconciliationIntervalMs: 20, signal: controller.signal})
      [Symbol.asyncIterator]();

    expect(await nextWithin(iterator)).toEqual({
      done: false,
      value: expect.objectContaining({
        cursor: 0,
        reason: "startup",
        status: expect.objectContaining({version: "0.5.0-alpha.0"}),
      }),
    });

    const externalStore = openLocalStore({paths});
    const external = createLocalCoordinator({store: externalStore, identity});
    const created = external.createTask("Observed after restart");
    expect(await nextWithin(iterator)).toEqual({
      done: false,
      value: expect.objectContaining({
        cursor: 1,
        reason: "event",
        status: expect.objectContaining({
          tasks: [expect.objectContaining({task_id: created.task_id})],
        }),
      }),
    });

    rmSync(join(paths.board, "status.json"));
    expect(await nextWithin(iterator)).toEqual({
      done: false,
      value: expect.objectContaining({cursor: 1, reason: "periodic"}),
    });
    expect(existsSync(join(paths.board, "status.json"))).toBe(true);

    controller.abort();
    expect(await nextWithin(iterator)).toEqual({done: true, value: undefined});
    externalStore.close();
    watchedStore.close();
  });

  it("returns one reconciled status snapshot in once mode", async () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const identity = createIdentityProfileStore({paths});
    const store = openLocalStore({paths});
    const coordinator = createLocalCoordinator({
      store,
      identity,
      board: createFilesystemBoard({paths}),
    });
    const iterator = coordinator.watch({once: true})[Symbol.asyncIterator]();

    expect(await nextWithin(iterator)).toMatchObject({
      done: false,
      value: {cursor: 0, reason: "startup"},
    });
    expect(await nextWithin(iterator)).toEqual({done: true, value: undefined});
    const invalid = coordinator.watch({intervalMs: 0})[Symbol.asyncIterator]();
    await expect(invalid.next()).rejects.toMatchObject({code: "invalid_watch_interval"});
    store.close();
  });
});
