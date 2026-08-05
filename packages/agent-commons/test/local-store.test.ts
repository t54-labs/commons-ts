import Database from "better-sqlite3";
import {mkdtempSync, readFileSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, ensureBaseDirectories} from "../src/config/index.js";
import {openLocalStore} from "../src/storage/index.js";

const fixturePath = new URL("../../../compatibility/fixtures/sqlite/current-local.sql", import.meta.url);
const temporaryDirectories: string[] = [];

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
    expect(tableShape(created)).toEqual(tableShape(oracle));
    expect(indexShape(created)).toEqual(indexShape(oracle));
    expect(foreignKeyShape(created)).toEqual(foreignKeyShape(oracle));
    expect(statSync(paths.localDatabase).mode & 0o777).toBe(0o600);

    created.close();
    oracle.close();
    store.close();
    store.close();
  });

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

  it("backs up to a separately reopenable database", async () => {
    const home = makeTemporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const backupPath = join(home, "backups", "commons.db");
    const store = openLocalStore({paths});

    await store.backup(backupPath);
    store.close();

    const backup = new Database(backupPath, {readonly: true});
    expect(backup.pragma("integrity_check", {simple: true})).toBe("ok");
    expect(backup.prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'").pluck().get()).toBe(
      "1",
    );
    backup.close();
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
});
