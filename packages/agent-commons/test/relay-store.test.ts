import Database from "better-sqlite3";
import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createCommonsPaths, ensureBaseDirectories} from "../src/config/index.js";
import {
  backupSqliteDatabase,
  openRelayStore,
  resolveSqliteBackupGeneration,
} from "../src/storage/index.js";

const fixtureRoot = new URL("../../../compatibility/fixtures/sqlite/", import.meta.url);
const temporaryDirectories: string[] = [];
const storageModuleUrl = new URL("../dist/storage/index.js", import.meta.url).href;
const configModuleUrl = new URL("../dist/config/index.js", import.meta.url).href;

interface RelayInitWorker {
  ready: Promise<void>;
  result: Promise<void>;
  worker: Worker;
}

function startRelayInitWorker(home: string): RelayInitWorker {
  const source = String.raw`
    const {parentPort, workerData} = require("node:worker_threads");
    Promise.all([import(workerData.storage), import(workerData.config)]).then(
      ([{openRelayStore}, {createCommonsPaths}]) => {
        parentPort.postMessage({type: "ready"});
        parentPort.once("message", (message) => {
          if (!message || message.type !== "start") return;
          try {
            const store = openRelayStore({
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
      const error = new Error(`Relay initialization worker exited with ${code}`);
      rejectReady(error);
      reject(error);
    });
  });
  void ready.catch(() => undefined);
  void result.catch(() => undefined);
  return {ready, result, worker};
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-store-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function fixture(name: string): string {
  return readFileSync(new URL(name, fixtureRoot), "utf8");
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
  return Object.fromEntries(
    Object.keys(tableShape(database)).map((table) => {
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

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay SQLite store migrations", () => {
  it("creates the current Python schema and required Relay pragmas", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const oracle = new Database(":memory:");
    oracle.exec(fixture("current-relay.sql"));

    const store = openRelayStore({paths});

    expect(store.journalMode()).toBe("wal");
    expect(store.foreignKeysEnabled()).toBe(true);
    expect(store.busyTimeoutMilliseconds()).toBe(30_000);
    expect(store.integrityCheck()).toBe("ok");
    const created = new Database(paths.relayDatabase, {readonly: true});
    expect(tableShape(created)).toEqual(tableShape(oracle));
    expect(indexShape(created)).toEqual(indexShape(oracle));
    expect(statSync(paths.relayDatabase).mode & 0o777).toBe(0o600);
    expect(
      created.prepare("SELECT key FROM relay_meta ORDER BY key").pluck().all(),
    ).toEqual([
      "event_hash_chain_v3",
      "event_hash_head_v3",
      "event_stream_id",
      "message_audience_backfill_v1",
      "message_receipts_backfill_v2",
      "typescript_schema_version",
    ]);
    expect(store.operationalStatus()).toMatchObject({
      ready: true,
      reason: null,
      migrations: {
        expected_version: 1,
        current_version: 1,
        pending: [],
      },
    });

    created.close();
    oracle.close();
    store.close();
  });

  it.runIf(process.platform !== "win32")(
    "rejects linked COMMONS_RELAY_DB files without modifying their targets",
    () => {
      for (const kind of ["symlink", "hardlink"] as const) {
        const root = makeTemporaryDirectory();
        const customParent = join(root, `${kind}-custom`);
        const target = join(root, `${kind}-target.db`);
        const path = join(customParent, "relay.db");
        mkdirSync(customParent, {mode: 0o700});
        const targetDatabase = new Database(target);
        targetDatabase.exec("CREATE TABLE sentinel(value TEXT NOT NULL)");
        targetDatabase.prepare("INSERT INTO sentinel(value) VALUES(?)").run(kind);
        targetDatabase.close();
        if (kind === "symlink") symlinkSync(target, path);
        else linkSync(target, path);
        const paths = createCommonsPaths({
          COMMONS_HOME: join(root, `${kind}-home`),
          COMMONS_RELAY_DB: path,
        });

        expect(() => openRelayStore({paths})).toThrowError(
          expect.objectContaining({code: "unsafe_sqlite_database_path"}),
        );
        const preserved = new Database(target, {readonly: true});
        expect(preserved.prepare("SELECT value FROM sentinel").pluck().get()).toBe(kind);
        expect(
          preserved
            .prepare("SELECT COUNT(*) FROM sqlite_master WHERE name = 'relay_meta'")
            .pluck()
            .get(),
        ).toBe(0);
        preserved.close();
      }
    },
  );

  it("serializes concurrent first opens into one complete migration state", async () => {
    const root = makeTemporaryDirectory();
    for (let cycle = 0; cycle < 8; cycle += 1) {
      const paths = createCommonsPaths({COMMONS_HOME: join(root, `home-${String(cycle)}`)});
      const workers = Array.from({length: 12}, () => startRelayInitWorker(paths.home));
      try {
        await Promise.all(workers.map((worker) => worker.ready));
        for (const worker of workers) worker.worker.postMessage({type: "start"});
        await Promise.all(workers.map((worker) => worker.result));
        await Promise.all(workers.map((worker) => worker.worker.terminate()));

        const database = new Database(paths.relayDatabase, {readonly: true});
        expect(database.pragma("integrity_check", {simple: true})).toBe("ok");
        expect(
          database
            .prepare(
              `SELECT key, COUNT(*) AS count FROM relay_meta
               WHERE key IN ('message_audience_backfill_v1', 'message_receipts_backfill_v2', 'typescript_schema_version')
               GROUP BY key ORDER BY key`,
            )
            .all(),
        ).toEqual([
          {key: "message_audience_backfill_v1", count: 1},
          {key: "message_receipts_backfill_v2", count: 1},
          {key: "typescript_schema_version", count: 1},
        ]);
        database.close();
        expect(statSync(`${paths.relayDatabase}.startup-mutex.db`).mode & 0o777).toBe(0o600);
      } finally {
        await Promise.allSettled(workers.map((worker) => worker.worker.terminate()));
      }
    }
  }, 60_000);

  it("backfills an unhashed compatible audit history from genesis", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.relayDatabase);
    setup.exec(fixture("current-relay.sql"));
    const insert = setup.prepare(
      `INSERT INTO audit_events(
         project_id, event_type, actor_agent_id, resource_id, payload, created_at
       ) VALUES(?, ?, ?, ?, ?, ?)`,
    );
    insert.run("audit", "first", "agent_first", null, "{\"step\":1}", "2026-08-09T20:00:00Z");
    insert.run("audit", "second", "agent_second", null, "{\"step\":2}", "2026-08-09T20:00:01Z");
    setup.close();

    openRelayStore({paths}).close();

    const database = new Database(paths.relayDatabase, {readonly: true});
    expect(
      database
        .prepare("SELECT COUNT(*) FROM relay_meta WHERE key LIKE 'event_hash_v3:%'")
        .pluck()
        .get(),
    ).toBe(2);
    expect(
      JSON.parse(
        String(
          database
            .prepare("SELECT value FROM relay_meta WHERE key = 'event_hash_head_v3'")
            .pluck()
            .get(),
        ),
      ),
    ).toMatchObject({event_id: 2, event_hash: expect.stringMatching(/^[0-9a-f]{64}$/u)});
    database.close();
  });

  it("indexes legacy ACK audits once instead of reparsing them for every broadcast", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.relayDatabase);
    setup.exec(fixture("current-relay.sql"));
    const timestamp = "2026-08-09T20:00:00Z";
    setup
      .prepare(
        `INSERT INTO agents(project_id, agent_id, runtime, registered_at, heartbeat_at)
         VALUES(?, ?, 'codex', ?, ?)`,
      )
      .run("receipts", "reader", timestamp, timestamp);
    const insertMessage = setup.prepare(
      `INSERT INTO messages(
         message_id, project_id, thread_id, sender_agent_id, recipient_agent_id,
         body, acked_at, created_at
       ) VALUES(?, 'receipts', 'thread', 'sender', NULL, ?, ?, ?)`,
    );
    const insertAudit = setup.prepare(
      `INSERT INTO audit_events(
         project_id, event_type, actor_agent_id, resource_id, payload, created_at
       ) VALUES('receipts', 'message.acked', 'reader', NULL, ?, ?)`,
    );
    const payloads = new Set<string>();
    for (let index = 0; index < 40; index += 1) {
      const messageId = `msg_${String(index).padStart(3, "0")}`;
      const payload = JSON.stringify({message_id: messageId});
      payloads.add(payload);
      insertMessage.run(messageId, messageId, timestamp, timestamp);
      insertAudit.run(payload, timestamp);
    }
    setup.close();

    const parse = vi.spyOn(JSON, "parse");
    try {
      openRelayStore({paths, requireUserPrefix: false}).close();
      expect(
        parse.mock.calls.filter(([value]) => typeof value === "string" && payloads.has(value)).length,
      ).toBe(payloads.size);
    } finally {
      parse.mockRestore();
    }
    const verification = new Database(paths.relayDatabase, {readonly: true});
    expect(verification.prepare("SELECT COUNT(*) FROM message_receipts").pluck().get()).toBe(40);
    verification.close();
  });

  it("rejects offline mutation of a previously hashed audit event", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({paths, requireUserPrefix: false});
    for (const suffix of ["first", "second", "third"]) {
      store.registerAgent({
        project_id: "audit",
        agent_id: `agent_${suffix}`,
        runtime: "codex",
        workspace: suffix,
      });
    }
    store.close();

    const tamper = new Database(paths.relayDatabase);
    const middleEventId = Number(
      tamper
        .prepare("SELECT event_id FROM audit_events ORDER BY event_id ASC LIMIT 1 OFFSET 1")
        .pluck()
        .get(),
    );
    tamper
      .prepare("UPDATE audit_events SET payload = ? WHERE event_id = ?")
      .run("{\"tampered\":true}", middleEventId);
    tamper.close();

    expect(() => openRelayStore({paths, requireUserPrefix: false})).toThrowError(
      expect.objectContaining({code: "relay_audit_chain_invalid"}),
    );
  });

  it("rejects offline deletion from a previously hashed audit history", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({paths, requireUserPrefix: false});
    for (const suffix of ["first", "second", "third"]) {
      store.registerAgent({
        project_id: "audit",
        agent_id: `agent_${suffix}`,
        runtime: "codex",
        workspace: suffix,
      });
    }
    store.close();

    const tamper = new Database(paths.relayDatabase);
    const middleEventId = Number(
      tamper
        .prepare("SELECT event_id FROM audit_events ORDER BY event_id ASC LIMIT 1 OFFSET 1")
        .pluck()
        .get(),
    );
    tamper.prepare("DELETE FROM audit_events WHERE event_id = ?").run(middleEventId);
    tamper.close();

    expect(() => openRelayStore({paths, requireUserPrefix: false})).toThrowError(
      expect.objectContaining({code: "relay_audit_chain_invalid"}),
    );
  });

  it("rejects downgrade of a partially hashed audit history to legacy backfill", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({paths, requireUserPrefix: false});
    for (const suffix of ["first", "second", "third", "fourth"]) {
      store.registerAgent({
        project_id: "audit",
        agent_id: `agent_${suffix}`,
        runtime: "codex",
        workspace: suffix,
      });
    }
    store.close();

    const tamper = new Database(paths.relayDatabase);
    const retainedEventId = Number(
      tamper.prepare("SELECT event_id FROM audit_events ORDER BY event_id ASC LIMIT 1").pluck().get(),
    );
    const tamperedEventId = Number(
      tamper
        .prepare("SELECT event_id FROM audit_events ORDER BY event_id ASC LIMIT 1 OFFSET 1")
        .pluck()
        .get(),
    );
    tamper.prepare("DELETE FROM relay_meta WHERE key IN (?, ?)").run(
      "event_hash_chain_v3",
      "event_hash_head_v3",
    );
    tamper
      .prepare("DELETE FROM relay_meta WHERE substr(key, 1, ?) = ? AND key <> ?")
      .run("event_hash_v3:".length, "event_hash_v3:", `event_hash_v3:${String(retainedEventId)}`);
    tamper
      .prepare("UPDATE audit_events SET payload = ? WHERE event_id = ?")
      .run("{\"tampered\":true}", tamperedEventId);
    tamper.close();

    expect(() => openRelayStore({paths, requireUserPrefix: false})).toThrowError(
      expect.objectContaining({code: "relay_audit_chain_invalid"}),
    );
  });

  it("records only verified backup completion and reports current versus stale age", async () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    let now = new Date("2026-08-07T12:00:00Z");
    let failBeforePublish = true;
    const store = openRelayStore({
      paths,
      now: () => new Date(now),
      backupFaultInjector: (boundary) => {
        if (failBeforePublish && boundary === "before-publish") {
          throw new Error("injected-before-publish");
        }
      },
    });

    expect(store.operationalStatus().backup).toEqual({
      state: "missing",
      last_success_at: null,
      age_seconds: null,
      max_age_seconds: 86_400,
    });

    const backupPath = join(root, "backups", "relay.db");
    mkdirSync(join(root, "backups"));
    const previousPath = join(root, "previous.db");
    const previous = new Database(previousPath);
    previous.exec("CREATE TABLE marker(value TEXT NOT NULL)");
    previous.prepare("INSERT INTO marker(value) VALUES('previous')").run();
    previous.close();
    await backupSqliteDatabase(previousPath, backupPath);
    await expect(store.backup(backupPath)).rejects.toThrow("injected-before-publish");
    expect(store.operationalStatus().backup.state).toBe("missing");
    const preserved = new Database(
      resolveSqliteBackupGeneration(backupPath).generation_path,
      {readonly: true},
    );
    expect(preserved.prepare("SELECT value FROM marker").pluck().get()).toBe("previous");
    preserved.close();

    failBeforePublish = false;
    await store.backup(backupPath);
    expect(store.operationalStatus().backup).toEqual({
      state: "current",
      last_success_at: "2026-08-07T12:00:00Z",
      age_seconds: 0,
      max_age_seconds: 86_400,
    });
    const invalidDestination = join(root, "invalid-backup-destination");
    mkdirSync(invalidDestination);
    await expect(store.backup(invalidDestination)).rejects.toThrow();
    expect(store.operationalStatus().backup.last_success_at).toBe("2026-08-07T12:00:00Z");

    now = new Date("2026-08-08T12:00:01Z");
    expect(store.operationalStatus().backup).toEqual({
      state: "stale",
      last_success_at: "2026-08-07T12:00:00Z",
      age_seconds: 86_401,
      max_age_seconds: 86_400,
    });
    const backup = new Database(
      resolveSqliteBackupGeneration(backupPath).generation_path,
      {readonly: true},
    );
    expect(backup.pragma("integrity_check", {simple: true})).toBe("ok");
    expect(
      backup
        .prepare("SELECT value FROM relay_meta WHERE key = 'last_verified_backup_at'")
        .pluck()
        .get(),
    ).toBe("2026-08-07T12:00:00Z");
    backup.close();
    store.close();
  });

  it("rejects unsafe Relay backup freshness policies", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});

    expect(() => openRelayStore({paths, backupMaxAgeSeconds: 59})).toThrowError(
      "Relay backup maximum age must be between 60 and 31536000 seconds",
    );
  });

  it("adds attribution columns without inventing an owner for a legacy Agent", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.relayDatabase);
    setup.exec(fixture("legacy-agent.sql"));
    setup.close();

    const store = openRelayStore({paths});
    store.close();

    const database = new Database(paths.relayDatabase, {readonly: true});
    const columns = (database.prepare("PRAGMA table_info(agents)").all() as Array<{name: string}>).map(
      (column) => column.name,
    );
    expect(columns).toEqual(expect.arrayContaining(["user_name", "user_slug", "host"]));
    expect(database.prepare("SELECT handle, user_name, user_slug, host FROM agents").get()).toEqual({
      handle: "legacy-agent",
      user_name: null,
      user_slug: null,
      host: null,
    });
    database.close();
  });

  it("backfills direct and legacy broadcast audience policies", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.relayDatabase);
    setup.exec(fixture("legacy-message-policy.sql"));
    setup.close();

    openRelayStore({paths}).close();
    const database = new Database(paths.relayDatabase, {readonly: true});
    expect(
      database.prepare("SELECT message_id, audience_policy FROM messages ORDER BY message_id").all(),
    ).toEqual([
      {message_id: "fixture-broadcast", audience_policy: "legacy_registered_at_send"},
      {message_id: "fixture-direct", audience_policy: "direct_recipient"},
    ]);
    database.close();
  });

  it("backfills audience and receipts exactly once", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.relayDatabase);
    setup.exec(fixture("current-relay.sql"));
    setup.exec(fixture("legacy-audience-seed.sql"));
    setup.close();

    openRelayStore({paths, now: () => new Date("2026-08-05T20:40:00Z")}).close();
    openRelayStore({paths, now: () => new Date("2026-08-05T20:41:00Z")}).close();

    const database = new Database(paths.relayDatabase, {readonly: true});
    expect(database.prepare("SELECT message_id, agent_id FROM message_audience").all()).toEqual([
      {message_id: "fixture-message", agent_id: "fixture-reader"},
    ]);
    expect(database.prepare("SELECT message_id, agent_id, acked_at FROM message_receipts").all()).toEqual([
      {
        message_id: "fixture-message",
        agent_id: "fixture-reader",
        acked_at: "2026-01-02T00:01:00Z",
      },
    ]);
    expect(database.prepare("SELECT COUNT(*) FROM relay_meta WHERE key LIKE 'message_%_backfill_%'").pluck().get()).toBe(2);
    database.close();
  });

  it("rolls back all migration writes when active resources collide", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    ensureBaseDirectories(paths);
    const setup = new Database(paths.relayDatabase);
    setup.exec(fixture("current-relay.sql"));
    setup.exec(fixture("legacy-resource-collision-seed.sql"));
    const beforeResources = setup.prepare("SELECT * FROM resources ORDER BY canonical_id").all();
    const beforeLeases = setup.prepare("SELECT * FROM leases ORDER BY lease_id").all();
    setup.close();

    expect(() =>
      openRelayStore({
        paths,
        now: () => new Date("2026-08-05T20:42:00Z"),
        nowSeconds: () => 1_786_000_000,
      }),
    ).toThrowError(expect.objectContaining({code: "resource_migration_conflict"}));

    const database = new Database(paths.relayDatabase, {readonly: true});
    expect(database.prepare("SELECT * FROM resources ORDER BY canonical_id").all()).toEqual(beforeResources);
    expect(database.prepare("SELECT * FROM leases ORDER BY lease_id").all()).toEqual(beforeLeases);
    expect(database.prepare("SELECT COUNT(*) FROM relay_meta").pluck().get()).toBe(0);
    database.close();
  });

  it("refuses an invalid or future TypeScript schema version", () => {
    for (const [storedVersion, code] of [
      ["not-an-integer", "invalid_schema_version"],
      ["2", "unsupported_schema_version"],
    ] as const) {
      const root = makeTemporaryDirectory();
      const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
      ensureBaseDirectories(paths);
      const setup = new Database(paths.relayDatabase);
      setup.exec(fixture("current-relay.sql"));
      setup
        .prepare("INSERT INTO relay_meta(key, value) VALUES('typescript_schema_version', ?)")
        .run(storedVersion);
      setup.close();

      expect(() => openRelayStore({paths})).toThrowError(expect.objectContaining({code}));
    }
  });
});
