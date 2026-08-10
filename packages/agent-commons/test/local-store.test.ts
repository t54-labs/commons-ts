import Database from "better-sqlite3";
import {mkdtempSync, readFileSync, rmSync, statSync, symlinkSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, ensureBaseDirectories} from "../src/config/index.js";
import {
  backupSqliteDatabase,
  openLocalStore,
  resolveSqliteBackupGeneration,
} from "../src/storage/index.js";

const fixturePath = new URL("../../../compatibility/fixtures/sqlite/current-local.sql", import.meta.url);
const localMessageSeedPath = new URL(
  "../../../compatibility/fixtures/sqlite/legacy-local-message-extension-seed.sql",
  import.meta.url,
);
const temporaryDirectories: string[] = [];
const storageModuleUrl = new URL("../dist/storage/index.js", import.meta.url).href;
const configModuleUrl = new URL("../dist/config/index.js", import.meta.url).href;

interface LocalInitWorker {
  ready: Promise<void>;
  result: Promise<void>;
  worker: Worker;
}

function startLocalInitWorker(home: string): LocalInitWorker {
  const source = String.raw`
    const {parentPort, workerData} = require("node:worker_threads");
    Promise.all([import(workerData.storage), import(workerData.config)]).then(
      ([{openLocalStore}, {createCommonsPaths}]) => {
        parentPort.postMessage({type: "ready"});
        parentPort.once("message", (message) => {
          if (!message || message.type !== "start") return;
          try {
            const store = openLocalStore({
              paths: createCommonsPaths({COMMONS_HOME: workerData.home}),
            });
            store.close();
            parentPort.postMessage({type: "result"});
          } catch (error) {
            parentPort.postMessage({
              type: "failure",
              message: error instanceof Error ? error.message : String(error),
            });
          }
        });
      },
      (error) => parentPort.postMessage({
        type: "failure",
        message: error instanceof Error ? error.message : String(error),
      }),
    );
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: {home, storage: storageModuleUrl, config: configModuleUrl},
  });
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const result = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: unknown) => {
      if (!message || typeof message !== "object") return;
      const payload = message as {type?: unknown; message?: unknown};
      if (payload.type === "ready") resolveReady();
      if (payload.type === "result") resolve();
      if (payload.type === "failure") reject(new Error(String(payload.message)));
    });
    worker.once("error", (error) => {
      rejectReady(error);
      reject(error);
    });
    worker.once("exit", (code) => {
      if (code === 0) return;
      const error = new Error(`local initialization worker exited with ${String(code)}`);
      rejectReady(error);
      reject(error);
    });
  });
  void ready.catch(() => undefined);
  void result.catch(() => undefined);
  return {ready, result, worker};
}

function makeTemporaryHome(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-store-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function tableShape(database: Database.Database): Record<string, string[]> {
  const names = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  return Object.fromEntries(
    names.map((name) => {
      const columns = database.prepare(`PRAGMA table_info(${JSON.stringify(name)})`).all() as Array<{
        name: string;
        type: string;
        notnull: number;
        dflt_value: string | null;
        pk: number;
      }>;
      return [
        name,
        columns.map(
          (column) =>
            `${column.name}:${column.type}:${column.notnull}:${column.dflt_value ?? "NULL"}:${column.pk}`,
        ),
      ];
    }),
  );
}

function indexShape(database: Database.Database): Record<string, string[]> {
  const tables = database
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .pluck()
    .all() as string[];
  return Object.fromEntries(
    tables.map((table) => {
      const indexes = database.prepare(`PRAGMA index_list(${JSON.stringify(table)})`).all() as Array<{
        name: string;
        unique: number;
        origin: string;
        partial: number;
      }>;
      return [
        table,
        indexes
          .map((index) => {
            const columns = database
              .prepare(`PRAGMA index_info(${JSON.stringify(index.name)})`)
              .all() as Array<{name: string}>;
            return `${index.name}:${index.unique}:${index.origin}:${index.partial}:${columns.map((column) => column.name).join(",")}`;
          })
          .toSorted(),
      ];
    }),
  );
}

function foreignKeyShape(database: Database.Database): Record<string, string[]> {
  const tables = Object.keys(tableShape(database));
  return Object.fromEntries(
    tables.map((table) => {
      const keys = database.prepare(`PRAGMA foreign_key_list(${JSON.stringify(table)})`).all() as Array<{
        table: string;
        from: string;
        to: string;
        on_update: string;
        on_delete: string;
      }>;
      return [
        table,
        keys
          .map((key) => `${key.from}->${key.table}.${key.to}:${key.on_update}:${key.on_delete}`)
          .toSorted(),
      ];
    }),
  );
}

function selectedShape(
  shape: Record<string, string[]>,
  tables: readonly string[],
): Record<string, string[]> {
  return Object.fromEntries(tables.map((table) => [table, shape[table] ?? []]));
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local SQLite store", () => {
  it("creates the Python-compatible schema with production pragmas and private permissions", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const oracle = new Database(":memory:");
    oracle.exec(readFileSync(fixturePath, "utf8"));

    const store = openLocalStore({paths});

    expect(store.schemaVersion()).toBe(1);
    expect(store.journalMode()).toBe("wal");
    expect(store.foreignKeysEnabled()).toBe(true);
    expect(store.busyTimeoutMilliseconds()).toBe(5_000);
    expect(store.integrityCheck()).toBe("ok");
    const created = new Database(paths.localDatabase, {readonly: true});
    const oracleTables = Object.keys(tableShape(oracle));
    expect(selectedShape(tableShape(created), oracleTables)).toEqual(tableShape(oracle));
    expect(selectedShape(indexShape(created), oracleTables)).toEqual(indexShape(oracle));
    expect(selectedShape(foreignKeyShape(created), oracleTables)).toEqual(foreignKeyShape(oracle));
    expect(Object.keys(tableShape(created))).toEqual(
      expect.arrayContaining([
        "audit_event_attributions",
        "message_policies",
        "message_audience",
        "message_receipts",
      ]),
    );
    expect(
      created
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .pluck()
        .all(),
    ).toEqual(["commons_ts_message_ack", "commons_ts_message_insert"]);
    expect(
      created.prepare("SELECT value FROM schema_meta WHERE key = ?").pluck().get("schema_version"),
    ).toBe("1");
    expect(
      created
        .prepare("SELECT value FROM schema_meta WHERE key = ?")
        .pluck()
        .get("typescript_schema_version"),
    ).toBe("1");
    expect(statSync(paths.localDatabase).mode & 0o777).toBe(0o600);

    created.close();
    oracle.close();
    store.close();
    store.close();
  });

  it.runIf(process.platform !== "win32")(
    "rejects a symlinked local database without modifying its target",
    () => {
      const home = makeTemporaryHome();
      const paths = createCommonsPaths({COMMONS_HOME: home});
      ensureBaseDirectories(paths);
      const target = join(home, "target.db");
      const targetDatabase = new Database(target);
      targetDatabase.exec("CREATE TABLE sentinel(value TEXT NOT NULL)");
      targetDatabase.prepare("INSERT INTO sentinel(value) VALUES('preserved')").run();
      targetDatabase.close();
      symlinkSync(target, paths.localDatabase);

      expect(() => openLocalStore({paths})).toThrowError(
        expect.objectContaining({code: "unsafe_sqlite_database_path"}),
      );
      const preserved = new Database(target, {readonly: true});
      expect(preserved.prepare("SELECT value FROM sentinel").pluck().get()).toBe("preserved");
      expect(
        preserved
          .prepare("SELECT COUNT(*) FROM sqlite_master WHERE name = 'schema_meta'")
          .pluck()
          .get(),
      ).toBe(0);
      preserved.close();
    },
  );

  it("serializes concurrent first opens into one complete local migration", async () => {
    const root = makeTemporaryHome();
    for (let cycle = 0; cycle < 8; cycle += 1) {
      const home = join(root, `concurrent-${String(cycle)}`);
      const paths = createCommonsPaths({COMMONS_HOME: home});
      const workers = Array.from({length: 12}, () => startLocalInitWorker(home));
      try {
        await Promise.all(workers.map((worker) => worker.ready));
        for (const worker of workers) worker.worker.postMessage({type: "start"});
        await Promise.all(workers.map((worker) => worker.result));
        await Promise.all(workers.map((worker) => worker.worker.terminate()));

        const database = new Database(paths.localDatabase, {readonly: true});
        expect(database.pragma("integrity_check", {simple: true})).toBe("ok");
        expect(
          database
            .prepare(
              `SELECT key, COUNT(*) AS count FROM schema_meta
               WHERE key IN ('schema_version', 'typescript_schema_version')
               GROUP BY key ORDER BY key`,
            )
            .all(),
        ).toEqual([
          {key: "schema_version", count: 1},
          {key: "typescript_schema_version", count: 1},
        ]);
        expect(
          database
            .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
            .pluck()
            .all(),
        ).toEqual(["commons_ts_message_ack", "commons_ts_message_insert"]);
        database.close();
        expect(statSync(`${paths.localDatabase}.startup-mutex.db`).mode & 0o777).toBe(0o600);
      } finally {
        await Promise.allSettled(workers.map((worker) => worker.worker.terminate()));
      }
    }
  }, 60_000);

  it("opens a Python-created database without losing existing rows", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.localDatabase);
    setup.exec(readFileSync(fixturePath, "utf8"));
    setup
      .prepare("INSERT INTO schema_meta(key, value) VALUES('schema_version', '1')")
      .run();
    setup
      .prepare(
        "INSERT INTO agents(agent_id, runtime, registered_at, heartbeat_at) VALUES(?, ?, ?, ?)",
      )
      .run("agent_python_fixture", "codex", "2026-08-05T00:00:00Z", "2026-08-05T00:00:00Z");
    setup.close();

    const store = openLocalStore({paths});
    store.close();

    const verification = new Database(paths.localDatabase, {readonly: true});
    expect(
      verification.prepare("SELECT runtime FROM agents WHERE agent_id = ?").pluck().get("agent_python_fixture"),
    ).toBe("codex");
    verification.close();
  });

  it("backfills legacy message policy, audience, and global receipts idempotently", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.localDatabase);
    setup.exec(readFileSync(fixturePath, "utf8"));
    setup.exec(readFileSync(localMessageSeedPath, "utf8"));
    setup.close();

    const first = openLocalStore({paths});
    first.close();
    const damaged = new Database(paths.localDatabase);
    damaged.exec("DROP TRIGGER commons_ts_message_ack; DROP TRIGGER commons_ts_message_insert;");
    damaged.close();
    const second = openLocalStore({paths});
    second.close();

    const verification = new Database(paths.localDatabase);
    expect(
      verification
        .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger' ORDER BY name")
        .pluck()
        .all(),
    ).toEqual(["commons_ts_message_ack", "commons_ts_message_insert"]);
    expect(
      verification
        .prepare("SELECT message_id, audience_policy FROM message_policies ORDER BY message_id")
        .all(),
    ).toEqual([
      {message_id: "msg_broadcast", audience_policy: "legacy_registered_at_send"},
      {message_id: "msg_direct", audience_policy: "direct_recipient"},
    ]);
    expect(
      verification
        .prepare("SELECT message_id, agent_id FROM message_audience ORDER BY message_id, agent_id")
        .all(),
    ).toEqual([
      {message_id: "msg_broadcast", agent_id: "reader"},
      {message_id: "msg_direct", agent_id: "reader"},
    ]);
    expect(
      verification
        .prepare("SELECT message_id, agent_id, acked_at FROM message_receipts ORDER BY message_id")
        .all(),
    ).toEqual([
      {
        message_id: "msg_broadcast",
        agent_id: "reader",
        acked_at: "2026-08-05T00:01:40Z",
      },
      {
        message_id: "msg_direct",
        agent_id: "reader",
        acked_at: "2026-08-05T00:01:30Z",
      },
    ]);

    verification
      .prepare(
        `INSERT INTO messages(
           message_id, thread_id, sender_agent_id, recipient_agent_id, body, created_at
         ) VALUES('msg_python_after', 'thread_legacy', 'sender', 'reader', 'after', '2026-08-05T00:03:00Z')`,
      )
      .run();
    expect(
      verification
        .prepare("SELECT audience_policy FROM message_policies WHERE message_id = ?")
        .pluck()
        .get("msg_python_after"),
    ).toBe("direct_recipient");
    expect(
      verification
        .prepare("SELECT agent_id FROM message_audience WHERE message_id = ?")
        .pluck()
        .get("msg_python_after"),
    ).toBe("reader");
    verification.close();
  });

  it("does not rescan a completed Cartesian broadcast backfill and keeps later Python writes live", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.localDatabase);
    setup.exec(readFileSync(fixturePath, "utf8"));
    setup.prepare("INSERT INTO schema_meta(key, value) VALUES('schema_version', '1')").run();
    const insertAgent = setup.prepare(
      `INSERT INTO agents(agent_id, runtime, status, registered_at, heartbeat_at)
       VALUES(?, 'codex', 'online', ?, ?)`,
    );
    insertAgent.run("sender", "2026-08-05T00:00:00Z", "2026-08-05T00:00:00Z");
    for (let index = 1; index <= 24; index += 1) {
      const agentId = `reader_${String(index).padStart(2, "0")}`;
      insertAgent.run(agentId, "2026-08-05T00:00:00Z", "2026-08-05T00:00:00Z");
    }
    setup
      .prepare(
        "INSERT INTO message_threads(thread_id, subject, created_at) VALUES(?, ?, ?)",
      )
      .run("thread_history", "history", "2026-08-05T00:01:00Z");
    const insertBroadcast = setup.prepare(
      `INSERT INTO messages(
         message_id, thread_id, sender_agent_id, recipient_agent_id, body, created_at
       ) VALUES(?, 'thread_history', 'sender', NULL, ?, '2026-08-05T00:01:00Z')`,
    );
    for (let index = 1; index <= 32; index += 1) {
      const suffix = String(index).padStart(2, "0");
      insertBroadcast.run(`msg_history_${suffix}`, `history ${suffix}`);
    }
    setup.close();

    const first = openLocalStore({paths});
    first.close();

    const guarded = new Database(paths.localDatabase);
    expect(
      guarded
        .prepare("SELECT value FROM schema_meta WHERE key = ?")
        .pluck()
        .get("local_message_extensions_backfill_v1"),
    ).toBe("complete");
    expect(guarded.prepare("SELECT COUNT(*) FROM message_audience").pluck().get()).toBe(768);
    guarded.exec(`
      CREATE TRIGGER commons_test_reject_redundant_audience
      BEFORE INSERT ON message_audience
      WHEN EXISTS(
        SELECT 1 FROM message_audience
        WHERE message_id = NEW.message_id AND agent_id = NEW.agent_id
      )
      BEGIN
        SELECT RAISE(ABORT, 'redundant audience rewrite');
      END;
    `);
    guarded.close();

    const reopenBoundaries: string[] = [];
    const second = openLocalStore({
      paths,
      migrationFaultInjector: (boundary) => reopenBoundaries.push(boundary.label),
    });
    expect(second.fetchInbox("reader_01", {limit: 1}).messages).toHaveLength(1);
    second.close();
    expect(
      reopenBoundaries.filter((label) => label.startsWith("message-extension-reconciliation")),
    ).toEqual([]);

    const python = new Database(paths.localDatabase);
    python
      .prepare(
        `INSERT INTO agents(agent_id, runtime, status, registered_at, heartbeat_at)
         VALUES(?, 'codex', 'online', ?, ?)`,
      )
      .run(
        "reader_python_after",
        "2026-08-05T00:02:00Z",
        "2026-08-05T00:02:00Z",
      );
    python
      .prepare(
        "INSERT INTO message_threads(thread_id, subject, created_at) VALUES(?, ?, ?)",
      )
      .run("thread_python_after", "python after", "2026-08-05T00:03:00Z");
    python
      .prepare(
        `INSERT INTO messages(
           message_id, thread_id, sender_agent_id, recipient_agent_id, body, created_at
         ) VALUES(?, ?, ?, NULL, ?, ?)`,
      )
      .run(
        "msg_python_after",
        "thread_python_after",
        "sender",
        "python after",
        "2026-08-05T00:03:00Z",
      );
    python
      .prepare("UPDATE messages SET acked_at = ? WHERE message_id = ?")
      .run("2026-08-05T00:04:00Z", "msg_python_after");
    expect(
      python
        .prepare("SELECT audience_policy FROM message_policies WHERE message_id = ?")
        .pluck()
        .get("msg_python_after"),
    ).toBe("legacy_registered_at_send");
    expect(
      python
        .prepare("SELECT COUNT(*) FROM message_audience WHERE message_id = ?")
        .pluck()
        .get("msg_python_after"),
    ).toBe(25);
    expect(
      python
        .prepare("SELECT COUNT(*) FROM message_receipts WHERE message_id = ?")
        .pluck()
        .get("msg_python_after"),
    ).toBe(25);
    python.close();

    const finalBoundaries: string[] = [];
    const final = openLocalStore({
      paths,
      migrationFaultInjector: (boundary) => finalBoundaries.push(boundary.label),
    });
    expect(
      final.fetchInbox("reader_python_after", {limit: 10}).messages,
    ).toEqual([
      expect.objectContaining({
        message_id: "msg_python_after",
        acknowledged_by_agent: true,
      }),
    ]);
    final.close();
    expect(
      finalBoundaries.filter((label) => label.startsWith("message-extension-reconciliation")),
    ).toEqual([]);
  });

  it("repairs messages written while the compatibility triggers were absent", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    openLocalStore({paths}).close();

    const python = new Database(paths.localDatabase);
    python.exec("DROP TRIGGER commons_ts_message_insert; DROP TRIGGER commons_ts_message_ack;");
    const insertAgent = python.prepare(
      `INSERT INTO agents(agent_id, runtime, status, registered_at, heartbeat_at)
       VALUES(?, 'codex', 'online', ?, ?)`,
    );
    insertAgent.run("sender", "2026-08-05T00:00:00Z", "2026-08-05T00:00:00Z");
    insertAgent.run("reader", "2026-08-05T00:00:00Z", "2026-08-05T00:00:00Z");
    python
      .prepare("INSERT INTO message_threads(thread_id, subject, created_at) VALUES(?, ?, ?)")
      .run("thread_trigger_gap", "trigger gap", "2026-08-05T00:01:00Z");
    python
      .prepare(
        `INSERT INTO messages(
           message_id, thread_id, sender_agent_id, recipient_agent_id, body, acked_at, created_at
         ) VALUES(?, ?, ?, NULL, ?, ?, ?)`,
      )
      .run(
        "msg_trigger_gap",
        "thread_trigger_gap",
        "sender",
        "written without triggers",
        "2026-08-05T00:02:00Z",
        "2026-08-05T00:01:00Z",
      );
    expect(
      python.prepare("SELECT COUNT(*) FROM message_policies").pluck().get(),
    ).toBe(0);
    python.close();

    const boundaries: string[] = [];
    const repaired = openLocalStore({
      paths,
      migrationFaultInjector: (boundary) => boundaries.push(boundary.label),
    });
    expect(repaired.fetchInbox("reader", {limit: 10}).messages).toEqual([
      expect.objectContaining({
        message_id: "msg_trigger_gap",
        acknowledged_by_agent: true,
      }),
    ]);
    repaired.close();
    expect(
      boundaries.some((label) => label.startsWith("message-extension-reconciliation")),
    ).toBe(true);

    const verification = new Database(paths.localDatabase, {readonly: true});
    expect(
      verification
        .prepare(
          `SELECT name FROM sqlite_master
           WHERE type = 'trigger' AND name IN (?, ?) ORDER BY name`,
        )
        .pluck()
        .all("commons_ts_message_ack", "commons_ts_message_insert"),
    ).toEqual(["commons_ts_message_ack", "commons_ts_message_insert"]);
    expect(verification.prepare("SELECT COUNT(*) FROM message_audience").pluck().get()).toBe(1);
    expect(verification.prepare("SELECT COUNT(*) FROM message_receipts").pluck().get()).toBe(1);
    verification.close();
  });

  it("backs up to a separately reopenable database", async () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const backupPath = join(home, "backups", "commons.db");
    const store = openLocalStore({paths});

    await store.backup(backupPath);
    store.close();

    const backup = new Database(
      resolveSqliteBackupGeneration(backupPath).generation_path,
      {readonly: true},
    );
    expect(backup.pragma("integrity_check", {simple: true})).toBe("ok");
    expect(backup.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").pluck().get()).toBe(
      "1",
    );
    expect(
      backup
        .prepare("SELECT value FROM schema_meta WHERE key = 'typescript_schema_version'")
        .pluck()
        .get(),
    ).toBe("1");
    expect(
      backup
        .prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('message_policies', 'message_audience', 'message_receipts') ORDER BY name",
        )
        .pluck()
        .all(),
    ).toEqual(["message_audience", "message_policies", "message_receipts"]);
    backup.close();
  });

  it("does not replace an existing backup when publication fails", async () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const backupPath = join(home, "existing-backup.db");
    const previousPath = join(home, "previous.db");
    const previous = new Database(previousPath);
    previous.exec("CREATE TABLE marker(value TEXT NOT NULL)");
    previous.prepare("INSERT INTO marker(value) VALUES('previous')").run();
    previous.close();
    await backupSqliteDatabase(previousPath, backupPath);
    const store = openLocalStore({
      paths,
      backupFaultInjector: (boundary) => {
        if (boundary === "before-publish") throw new Error("injected-before-publish");
      },
    });

    await expect(store.backup(backupPath)).rejects.toThrow("injected-before-publish");

    const verification = new Database(
      resolveSqliteBackupGeneration(backupPath).generation_path,
      {readonly: true},
    );
    expect(verification.prepare("SELECT value FROM marker").pluck().get()).toBe("previous");
    verification.close();
    store.close();
  });

  it("refuses a database from a newer incompatible schema", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.localDatabase);
    setup.exec("CREATE TABLE schema_meta(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    setup.prepare("INSERT INTO schema_meta(key, value) VALUES('schema_version', '999')").run();
    setup.close();

    expect(() => openLocalStore({paths})).toThrowError(
      expect.objectContaining({
        code: "unsupported_schema_version",
        message: "Commons database schema 999 is newer than supported schema 1",
      }),
    );
  });

  it("refuses a newer TypeScript extension without changing the Python schema version", () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.localDatabase);
    setup.exec(readFileSync(fixturePath, "utf8"));
    setup
      .prepare("INSERT INTO schema_meta(key, value) VALUES('schema_version', '1')")
      .run();
    setup
      .prepare("INSERT INTO schema_meta(key, value) VALUES('typescript_schema_version', '999')")
      .run();
    setup.close();

    expect(() => openLocalStore({paths})).toThrowError(
      expect.objectContaining({
        code: "unsupported_typescript_schema_version",
        message: "TypeScript extension schema 999 is newer than supported schema 1",
      }),
    );
    const verification = new Database(paths.localDatabase, {readonly: true});
    expect(
      verification.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").pluck().get(),
    ).toBe("1");
    verification.close();
  });
});
