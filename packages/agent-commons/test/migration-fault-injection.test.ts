import Database from "better-sqlite3";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, ensureBaseDirectories} from "../src/config/index.js";
import type {CommonsPaths} from "../src/config/index.js";
import {canonicalJson, hashAuditEvent} from "../src/core/index.js";
import {openRuntimeHookStateStore} from "../src/runtime-adapters/index.js";
import {
  backupSqliteDatabase,
  openLocalStore,
  openRelayStore,
  openRemoteSubscriptionStore,
  openRuntimeWakeStore,
  resolveSqliteBackupGeneration,
  restoreSqliteBackup,
} from "../src/storage/index.js";
import type {
  MigrationFaultInjector,
  MigrationStatementBoundary,
} from "../src/storage/index.js";
import {
  LOCAL_EXTENSION_MIGRATIONS,
} from "../src/storage/local-schema.js";
import {splitSqlStatements} from "../src/storage/migration-runner.js";

const fixtureRoot = new URL("../../../compatibility/fixtures/sqlite/", import.meta.url);
const temporaryDirectories: string[] = [];

interface CloseableStore {
  close(): void;
}

interface MigrationScenario {
  name: string;
  databasePath(paths: CommonsPaths): string;
  prepare(paths: CommonsPaths): void;
  open(paths: CommonsPaths, faultInjector?: MigrationFaultInjector): CloseableStore;
  verify(paths: CommonsPaths): void;
}

interface DatabaseSnapshot {
  schema: unknown[];
  rows: Record<string, string[]>;
}

class InjectedMigrationFault extends Error {
  constructor(readonly boundary: MigrationStatementBoundary) {
    super(`injected migration fault at ${boundary.store}:${String(boundary.ordinal)}:${boundary.label}`);
    this.name = "InjectedMigrationFault";
  }
}

function temporaryRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(root);
  return root;
}

function fixture(name: string): string {
  return readFileSync(new URL(name, fixtureRoot), "utf8");
}

function quotedIdentifier(value: string): string {
  return `"${value.replaceAll('"', '""')}"`;
}

function databaseSnapshot(path: string): DatabaseSnapshot {
  const database = new Database(path, {readonly: true, fileMustExist: true});
  try {
    const schema = database
      .prepare(
        `SELECT type, name, tbl_name, sql
         FROM sqlite_master
         WHERE name NOT LIKE 'sqlite_autoindex_%'
         ORDER BY type, name`,
      )
      .all();
    const tables = database
      .prepare(
        `SELECT name FROM sqlite_master
         WHERE type = 'table'
           AND (name NOT LIKE 'sqlite_%' OR name = 'sqlite_sequence')
         ORDER BY name`,
      )
      .pluck()
      .all() as string[];
    const rows = Object.fromEntries(
      tables.map((table) => [
        table,
        (database.prepare(`SELECT * FROM ${quotedIdentifier(table)}`).all() as Record<string, unknown>[])
          .map((row) => canonicalJson(row))
          .toSorted(),
      ]),
    );
    return {schema, rows};
  } finally {
    database.close();
  }
}

function databaseIntegrity(path: string): string {
  const database = new Database(path, {readonly: true, fileMustExist: true});
  try {
    return String(database.pragma("integrity_check", {simple: true}));
  } finally {
    database.close();
  }
}

function expectPrivateDatabaseFiles(path: string): void {
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    if (existsSync(candidate)) expect(statSync(candidate).mode & 0o777).toBe(0o600);
  }
}

async function restoreBackup(backup: string, destination: string): Promise<void> {
  await restoreSqliteBackup(backup, destination);
}

function expectLocalAuditIntegrity(path: string, expectedCount: number): void {
  const database = new Database(path, {readonly: true, fileMustExist: true});
  try {
    const rows = database
      .prepare(
        `SELECT event_id, event_type, payload, prev_hash, event_hash, created_at
         FROM audit_events ORDER BY event_id`,
      )
      .all() as Array<{
        event_id: number;
        event_type: string;
        payload: string;
        prev_hash: string;
        event_hash: string;
        created_at: string;
      }>;
    expect(rows).toHaveLength(expectedCount);
    let previous = "0".repeat(64);
    for (const row of rows) {
      expect(row.prev_hash).toBe(previous);
      const payload = JSON.parse(row.payload) as Record<string, unknown>;
      expect(row.event_hash).toBe(
        hashAuditEvent(previous, row.event_type, payload, row.created_at),
      );
      previous = row.event_hash;
    }
  } finally {
    database.close();
  }
}

async function exerciseFaultMatrix(scenario: MigrationScenario): Promise<MigrationStatementBoundary[]> {
  const root = temporaryRoot(`commons-migration-fault-${scenario.name}-`);
  const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
  ensureBaseDirectories(paths);
  scenario.prepare(paths);
  const databasePath = scenario.databasePath(paths);
  const backupPath = join(root, "backups", `${scenario.name}.sqlite3`);
  const before = databaseSnapshot(databasePath);
  await backupSqliteDatabase(databasePath, backupPath);
  const generationPath = resolveSqliteBackupGeneration(backupPath).generation_path;
  const backup = databaseSnapshot(generationPath);
  expect(backup).toEqual(before);
  expect(databaseIntegrity(generationPath)).toBe("ok");
  expect(statSync(generationPath).mode & 0o777).toBe(0o600);

  const boundaries: MigrationStatementBoundary[] = [];
  await restoreBackup(backupPath, databasePath);
  scenario.open(paths, (boundary) => boundaries.push({...boundary})).close();
  expect(boundaries.length).toBeGreaterThan(0);
  expect(boundaries.map((boundary) => boundary.ordinal)).toEqual(
    Array.from({length: boundaries.length}, (_, index) => index + 1),
  );
  expect(new Set(boundaries.map((boundary) => boundary.store))).toEqual(new Set([scenario.name]));
  scenario.verify(paths);

  for (const expectedBoundary of boundaries) {
    await restoreBackup(backupPath, databasePath);
    expect(() =>
      scenario.open(paths, (boundary) => {
        if (boundary.ordinal === expectedBoundary.ordinal) {
          expect(boundary).toEqual(expectedBoundary);
          throw new InjectedMigrationFault(boundary);
        }
      }),
    ).toThrowError(InjectedMigrationFault);

    expect(databaseSnapshot(databasePath)).toEqual(before);
    expect(databaseIntegrity(databasePath)).toBe("ok");
    expectPrivateDatabaseFiles(databasePath);

    scenario.open(paths).close();
    scenario.verify(paths);
    expect(databaseIntegrity(databasePath)).toBe("ok");
    expectPrivateDatabaseFiles(databasePath);
    expect(databaseSnapshot(generationPath)).toEqual(backup);
  }
  return boundaries;
}

function seedLocalAudit(database: Database.Database): void {
  let previous = "0".repeat(64);
  for (const [eventType, payload, createdAt] of [
    ["fixture.started", {fixture: "local", sequence: 1}, "2026-08-05T00:04:00Z"],
    ["fixture.completed", {fixture: "local", sequence: 2}, "2026-08-05T00:05:00Z"],
  ] as const) {
    const hash = hashAuditEvent(previous, eventType, payload, createdAt);
    const result = database
      .prepare(
        `INSERT INTO audit_events(
           event_type, payload, prev_hash, event_hash, created_at
         ) VALUES(?, ?, ?, ?, ?)`,
      )
      .run(eventType, canonicalJson(payload), previous, hash, createdAt);
    database.prepare("INSERT INTO event_outbox(event_id) VALUES(?)").run(result.lastInsertRowid);
    previous = hash;
  }
}

const localScenario: MigrationScenario = {
  name: "local",
  databasePath: (paths) => paths.localDatabase,
  prepare: (paths) => {
    const database = new Database(paths.localDatabase);
    try {
      database.exec(fixture("current-local.sql"));
      database.exec(fixture("legacy-local-message-extension-seed.sql"));
      seedLocalAudit(database);
    } finally {
      database.close();
    }
  },
  open: (paths, faultInjector) => openLocalStore({
    paths,
    ...(faultInjector ? {migrationFaultInjector: faultInjector} : {}),
  }),
  verify: (paths) => {
    const store = openLocalStore({paths});
    try {
      expect(store.schemaVersion()).toBe(1);
      expect(store.extensionSchemaVersion()).toBe(1);
      expect(store.verifyAudit()).toEqual({ok: true, checked: 2, errors: []});
      expect(store.integrityCheck()).toBe("ok");
    } finally {
      store.close();
    }
    expectLocalAuditIntegrity(paths.localDatabase, 2);
    const database = new Database(paths.localDatabase, {readonly: true});
    try {
      expect(database.prepare("SELECT COUNT(*) FROM messages").pluck().get()).toBe(2);
      expect(database.prepare("SELECT COUNT(*) FROM message_policies").pluck().get()).toBe(2);
      expect(database.prepare("SELECT COUNT(*) FROM message_audience").pluck().get()).toBe(2);
      expect(database.prepare("SELECT COUNT(*) FROM message_receipts").pluck().get()).toBe(2);
      expect(
        database.prepare("SELECT value FROM schema_meta WHERE key = ?").pluck()
          .get("local_message_extensions_backfill_v1"),
      ).toBe("complete");
    } finally {
      database.close();
    }
  },
};

function prepareLegacyRelay(paths: CommonsPaths): void {
  const database = new Database(paths.relayDatabase);
  try {
    database.exec(fixture("current-relay.sql"));
    database.exec("DROP TABLE agents; DROP TABLE messages;");
    database.exec(fixture("legacy-agent.sql"));
    database.exec(fixture("legacy-message-policy.sql"));
    database.exec(`
      INSERT INTO agents(
        project_id, agent_id, handle, contact_code, name, runtime, status,
        registered_at, heartbeat_at
      ) VALUES
        ('fixture-project', 'fixture-sender', 'legacy-sender', 'ABC235', 'Sender',
         'codex', 'online', '2025-12-31T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('fixture-project', 'fixture-reader', 'legacy-reader', 'ABC236', 'Reader',
         'claude-code', 'online', '2025-12-31T00:00:00Z', '2026-01-01T00:00:00Z');

      UPDATE messages SET acked_at = '2026-01-01T00:01:00Z';
      INSERT INTO messages(
        message_id, project_id, thread_id, sender_agent_id, recipient_agent_id,
        message_type, body, acked_at, created_at
      ) VALUES(
        'fixture-uncertain', 'fixture-project', 'fixture-thread-uncertain',
        'fixture-sender', NULL, 'broadcast', 'Synthetic uncertain receipt',
        '2026-01-01T00:02:00Z', '2026-01-01T00:01:30Z'
      );

      INSERT INTO audit_events(
        project_id, event_type, actor_agent_id, payload, created_at
      ) VALUES
        ('fixture-project', 'message.acked', 'fixture-reader',
         '{"message_id":"fixture-broadcast"}', '2026-01-01T00:01:00Z'),
        ('fixture-project', 'fixture.preserved', 'fixture-agent',
         '{"fixture":"relay"}', '2026-01-01T00:03:00Z');

      INSERT INTO resources(project_id, canonical_id, fencing_epoch, created_at, updated_at)
      VALUES
        ('fixture-project', 'deploy-slot:fixture/staging', 7,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('fixture-project', 'DEPLOY-SLOT:Fixture//Staging/', 4,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z'),
        ('fixture-project', 'PATH:Fixture//Repo/', 2,
         '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z');

      INSERT INTO leases(
        lease_id, project_id, resource_id, canonical_resource_id, mode,
        holder_agent_id, state, fencing_epoch, acquired_at, expires_at, released_at
      ) VALUES
        ('fixture-merged-lease', 'fixture-project', 'DEPLOY-SLOT:Fixture//Staging/',
         'DEPLOY-SLOT:Fixture//Staging/', 'exclusive', 'fixture-agent', 'released', 4,
         '2026-01-01T00:00:00Z', 1, '2026-01-01T00:00:01Z'),
        ('fixture-renamed-lease', 'fixture-project', 'PATH:Fixture//Repo/',
         'PATH:Fixture//Repo/', 'write', 'fixture-agent', 'released', 2,
         '2026-01-01T00:00:00Z', 1, '2026-01-01T00:00:01Z');
    `);
  } finally {
    database.close();
  }
}

const relayScenario: MigrationScenario = {
  name: "relay",
  databasePath: (paths) => paths.relayDatabase,
  prepare: prepareLegacyRelay,
  open: (paths, faultInjector) => openRelayStore({
    paths,
    now: () => new Date("2026-08-09T00:00:00Z"),
    nowSeconds: () => 1_786_233_600,
    ...(faultInjector ? {migrationFaultInjector: faultInjector} : {}),
  }),
  verify: (paths) => {
    const store = openRelayStore({
      paths,
      now: () => new Date("2026-08-09T00:00:00Z"),
      nowSeconds: () => 1_786_233_600,
    });
    try {
      expect(store.integrityCheck()).toBe("ok");
      expect(store.operationalStatus()).toMatchObject({
        ready: true,
        migrations: {current_version: 1, pending: []},
      });
    } finally {
      store.close();
    }
    const database = new Database(paths.relayDatabase, {readonly: true});
    try {
      expect(
        (database.prepare("PRAGMA table_info(agents)").all() as Array<{name: string}>)
          .map((column) => column.name),
      ).toEqual(expect.arrayContaining(["user_name", "user_slug", "host"]));
      expect(database.prepare("SELECT COUNT(*) FROM audit_events").pluck().get()).toBe(2);
      expect(database.prepare("SELECT COUNT(*) FROM message_audience").pluck().get()).toBe(5);
      expect(database.prepare("SELECT COUNT(*) FROM message_receipts").pluck().get()).toBe(2);
      expect(database.prepare("SELECT canonical_id FROM resources ORDER BY canonical_id").pluck().all())
        .toEqual(["deploy-slot:fixture/staging", "path:fixture/repo"]);
      expect(
        database.prepare("SELECT canonical_resource_id FROM leases ORDER BY lease_id").pluck().all(),
      ).toEqual(["deploy-slot:fixture/staging", "path:fixture/repo"]);
      expect(
        database.prepare("SELECT value FROM relay_meta WHERE key = ?").pluck()
          .get("uncertain_legacy_broadcast_receipts"),
      ).toBe("1");
    } finally {
      database.close();
    }
  },
};

const remoteSubscriptionScenario: MigrationScenario = {
  name: "remote-subscription",
  databasePath: (paths) => paths.remoteSubscriptionDatabase,
  prepare: (paths) => {
    const database = new Database(paths.remoteSubscriptionDatabase);
    try {
      database.exec("CREATE TABLE migration_sentinel(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      database.prepare("INSERT INTO migration_sentinel(key, value) VALUES('before', 'preserved')").run();
    } finally {
      database.close();
    }
  },
  open: (paths, faultInjector) => openRemoteSubscriptionStore({
    paths,
    ...(faultInjector ? {migrationFaultInjector: faultInjector} : {}),
  }),
  verify: (paths) => {
    const store = openRemoteSubscriptionStore({paths});
    try {
      expect(store.schemaVersion()).toBe(1);
    } finally {
      store.close();
    }
    const database = new Database(paths.remoteSubscriptionDatabase, {readonly: true});
    try {
      expect(database.prepare("SELECT value FROM migration_sentinel WHERE key = 'before'").pluck().get())
        .toBe("preserved");
    } finally {
      database.close();
    }
  },
};

const runtimeHookScenario: MigrationScenario = {
  name: "runtime-hook",
  databasePath: (paths) => paths.runtimeHookDatabase,
  prepare: (paths) => {
    const database = new Database(paths.runtimeHookDatabase);
    try {
      database.exec(`
        CREATE TABLE runtime_hook_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO runtime_hook_meta(key, value) VALUES('schema_version', '2');
        CREATE TABLE runtime_sessions (
          runtime TEXT NOT NULL,
          session_id TEXT NOT NULL,
          workspace TEXT NOT NULL,
          mode TEXT NOT NULL,
          remote_name TEXT,
          project_id TEXT,
          user_slug TEXT NOT NULL,
          agent_id TEXT NOT NULL,
          handle TEXT NOT NULL,
          contact_code TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          PRIMARY KEY(runtime, session_id, workspace)
        );
        INSERT INTO runtime_sessions(
          runtime, session_id, workspace, mode, remote_name, project_id,
          user_slug, agent_id, handle, contact_code, created_at, updated_at
        ) VALUES(
          'codex', 'session_legacy', '/workspace/example', 'remote', 'default',
          'commons-team', 'sergio', 'agent_legacy', 'sergio-codex-legacy', 'ABC237',
          '2026-08-07T16:00:00Z', '2026-08-07T16:00:00Z'
        );
        CREATE TABLE migration_sentinel(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        INSERT INTO migration_sentinel(key, value) VALUES('before', 'preserved');
      `);
    } finally {
      database.close();
    }
  },
  open: (paths, faultInjector) => openRuntimeHookStateStore({
    paths,
    ...(faultInjector ? {migrationFaultInjector: faultInjector} : {}),
  }),
  verify: (paths) => {
    const store = openRuntimeHookStateStore({paths});
    try {
      expect(store.schemaVersion()).toBe(3);
      expect(store.sessionLifecycleState({
        runtime: "codex",
        session_id: "session_legacy",
        workspace: "/workspace/example",
      })).toBe("active");
    } finally {
      store.close();
    }
    const database = new Database(paths.runtimeHookDatabase, {readonly: true});
    try {
      expect(database.prepare("SELECT value FROM migration_sentinel WHERE key = 'before'").pluck().get())
        .toBe("preserved");
    } finally {
      database.close();
    }
  },
};

const runtimeWakeScenario: MigrationScenario = {
  name: "runtime-wake",
  databasePath: (paths) => paths.runtimeWakeDatabase,
  prepare: (paths) => {
    const store = openRuntimeWakeStore({paths, ownerProcessToken: "migration-fixture"});
    try {
      store.upsertTarget({
        remote: "default",
        project: "commons-team",
        subscriber: "fixture-subscriber",
        agent_id: "agent_fixture",
        runtime: "cline",
        workspace: "/workspace/example",
      });
    } finally {
      store.close();
    }
    const database = new Database(paths.runtimeWakeDatabase);
    try {
      database.prepare("UPDATE runtime_wake_meta SET value = '1' WHERE key = 'schema_version'").run();
      database.exec("ALTER TABLE runtime_wake_notifications DROP COLUMN executed_at;");
      database.exec("DROP TABLE runtime_wake_tombstones; DROP TABLE runtime_wake_activations;");
      database.exec("CREATE TABLE migration_sentinel(key TEXT PRIMARY KEY, value TEXT NOT NULL)");
      database.prepare("INSERT INTO migration_sentinel(key, value) VALUES('before', 'preserved')").run();
    } finally {
      database.close();
    }
  },
  open: (paths, faultInjector) => openRuntimeWakeStore({
    paths,
    ownerProcessToken: "migration-fixture",
    ...(faultInjector ? {migrationFaultInjector: faultInjector} : {}),
  }),
  verify: (paths) => {
    const store = openRuntimeWakeStore({paths, ownerProcessToken: "migration-fixture"});
    try {
      expect(store.schemaVersion()).toBe(3);
      expect(store.getTarget({
        remote: "default",
        project: "commons-team",
        subscriber: "fixture-subscriber",
      })).toMatchObject({agent_id: "agent_fixture", runtime: "cline"});
    } finally {
      store.close();
    }
    const database = new Database(paths.runtimeWakeDatabase, {readonly: true});
    try {
      expect(database.prepare("SELECT value FROM migration_sentinel WHERE key = 'before'").pluck().get())
        .toBe("preserved");
      expect(
        database.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('runtime_wake_tombstones', 'runtime_wake_activations') ORDER BY name",
        ).pluck().all(),
      ).toEqual(["runtime_wake_activations", "runtime_wake_tombstones"]);
    } finally {
      database.close();
    }
  },
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("migration statement fault injection", () => {
  it("keeps each trigger body in one executable SQLite statement", () => {
    const statements = splitSqlStatements(LOCAL_EXTENSION_MIGRATIONS[0]!.sql);
    expect(statements).toHaveLength(8);
    expect(statements.filter((statement) => statement.includes("CREATE TRIGGER"))).toHaveLength(2);
    expect(statements.filter((statement) => statement.includes("CREATE TRIGGER")))
      .toEqual(statements.filter((statement) => statement.includes("CREATE TRIGGER") && statement.endsWith("END;")));
  });

  it("rolls back and recovers the Python local database at every statement boundary", async () => {
    const boundaries = await exerciseFaultMatrix(localScenario);
    expect(boundaries).toHaveLength(36);
  }, 60_000);

  it("rolls back and recovers the legacy Relay database at every statement boundary", async () => {
    const boundaries = await exerciseFaultMatrix(relayScenario);
    expect(boundaries).toHaveLength(48);
  }, 60_000);

  it("rolls back and recovers subscription state at every statement boundary", async () => {
    const boundaries = await exerciseFaultMatrix(remoteSubscriptionScenario);
    expect(boundaries).toHaveLength(6);
  }, 30_000);

  it("rolls back and recovers runtime-hook v2 state at every statement boundary", async () => {
    const boundaries = await exerciseFaultMatrix(runtimeHookScenario);
    expect(boundaries).toHaveLength(9);
  }, 30_000);

  it("rolls back and recovers runtime-wake v1 state at every statement boundary", async () => {
    const boundaries = await exerciseFaultMatrix(runtimeWakeScenario);
    expect(boundaries).toHaveLength(11);
  }, 30_000);
});
