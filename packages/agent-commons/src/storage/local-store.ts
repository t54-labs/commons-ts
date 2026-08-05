import Database from "better-sqlite3";
import {chmodSync, mkdirSync} from "node:fs";
import {dirname} from "node:path";
import type {CommonsPaths} from "../config/index.js";
import {ensureBaseDirectories} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import {LOCAL_SCHEMA, LOCAL_SCHEMA_COLUMNS, LOCAL_SCHEMA_VERSION} from "./local-schema.js";

export interface OpenLocalStoreOptions {
  paths: CommonsPaths;
}

export interface LocalStore {
  readonly path: string;
  schemaVersion(): number;
  journalMode(): string;
  foreignKeysEnabled(): boolean;
  busyTimeoutMilliseconds(): number;
  integrityCheck(): string;
  backup(destination: string): Promise<void>;
  close(): void;
}

interface SchemaVersionRow {
  value: string;
}

interface TableInfoRow {
  name: string;
}

function setPrivateFileMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function tableExists(database: Database.Database, name: string): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .pluck()
      .get(name),
  );
}

function readSchemaVersion(database: Database.Database): number | null {
  if (!tableExists(database, "schema_meta")) return null;
  const row = database
    .prepare("SELECT value FROM schema_meta WHERE key = 'schema_version'")
    .get() as SchemaVersionRow | undefined;
  if (!row) return null;
  const version = Number(row.value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new CommonsError(`invalid Commons database schema version: ${row.value}`, {
      code: "invalid_schema_version",
      details: {value: row.value},
      remediation: "Restore a verified backup or repair schema_meta before retrying.",
    });
  }
  return version;
}

function verifySchema(database: Database.Database): void {
  for (const [table, expectedColumns] of Object.entries(LOCAL_SCHEMA_COLUMNS)) {
    if (!tableExists(database, table)) {
      throw new CommonsError(`Commons database is missing required table: ${table}`, {
        code: "incompatible_database_schema",
        details: {table},
      });
    }
    const actualColumns = (
      database.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as TableInfoRow[]
    ).map((column) => column.name);
    if (
      actualColumns.length !== expectedColumns.length ||
      actualColumns.some((column, index) => column !== expectedColumns[index])
    ) {
      throw new CommonsError(`Commons database table has incompatible columns: ${table}`, {
        code: "incompatible_database_schema",
        details: {table, expected_columns: expectedColumns, actual_columns: actualColumns},
        remediation: "Restore a verified Python 0.4.x backup before retrying the TypeScript CLI.",
      });
    }
  }
}

export function openLocalStore(options: OpenLocalStoreOptions): LocalStore {
  ensureBaseDirectories(options.paths);
  const database = new Database(options.paths.localDatabase, {timeout: 30_000});
  try {
    const existingVersion = readSchemaVersion(database);
    if (existingVersion !== null && existingVersion > LOCAL_SCHEMA_VERSION) {
      throw new CommonsError(
        `Commons database schema ${existingVersion} is newer than supported schema ${LOCAL_SCHEMA_VERSION}`,
        {
          code: "unsupported_schema_version",
          details: {database: options.paths.localDatabase, supported: LOCAL_SCHEMA_VERSION, actual: existingVersion},
          remediation: "Upgrade agent-commons before opening this database.",
        },
      );
    }
    database.pragma("foreign_keys = ON");
    database.pragma("journal_mode = WAL");
    database.pragma("busy_timeout = 5000");
    database
      .transaction(() => {
        database.exec(LOCAL_SCHEMA);
        database
          .prepare("INSERT OR REPLACE INTO schema_meta(key, value) VALUES('schema_version', ?)")
          .run(String(LOCAL_SCHEMA_VERSION));
        verifySchema(database);
      })
      .immediate();
    setPrivateFileMode(options.paths.localDatabase);
  } catch (error: unknown) {
    database.close();
    throw error;
  }

  let closed = false;
  return {
    path: options.paths.localDatabase,
    schemaVersion: () => readSchemaVersion(database) ?? LOCAL_SCHEMA_VERSION,
    journalMode: () => String(database.pragma("journal_mode", {simple: true})),
    foreignKeysEnabled: () => Number(database.pragma("foreign_keys", {simple: true})) === 1,
    busyTimeoutMilliseconds: () => Number(database.pragma("busy_timeout", {simple: true})),
    integrityCheck: () => String(database.pragma("integrity_check", {simple: true})),
    backup: async (destination) => {
      mkdirSync(dirname(destination), {mode: 0o700, recursive: true});
      await database.backup(destination);
      setPrivateFileMode(destination);
    },
    close: () => {
      if (closed) return;
      closed = true;
      database.close();
    },
  };
}
