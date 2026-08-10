import type Database from "better-sqlite3";
import {CommonsError} from "../contracts/index.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";

export type SqliteMaintenanceLockMode = "shared" | "exclusive";

export interface SqliteMaintenanceLock {
  readonly path: string;
  close(): void;
}

function errorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function validateTimeout(value: number): number {
  if (!Number.isSafeInteger(value) || value < 1 || value > 300_000) {
    throw new CommonsError(
      "SQLite maintenance lock timeout must be between 1 and 300000 milliseconds",
      {code: "invalid_maintenance_lock_timeout"},
    );
  }
  return value;
}

function beginLock(database: Database.Database, mode: SqliteMaintenanceLockMode): void {
  database.exec(mode === "exclusive" ? "BEGIN EXCLUSIVE" : "BEGIN");
  database
    .prepare("SELECT COUNT(*) FROM sqlite_schema")
    .get();
}

export function openSqliteMaintenanceLock(
  databasePath: string,
  mode: SqliteMaintenanceLockMode,
  timeoutMilliseconds = 30_000,
): SqliteMaintenanceLock {
  const timeout = validateTimeout(timeoutMilliseconds);
  const path = `${databasePath}.maintenance-mutex.db`;
  const guarded = openPrivateSqliteDatabase(
    path,
    {timeout},
    "SQLite maintenance mutex database",
  );
  const database = guarded.database;
  try {
    database.pragma(`busy_timeout = ${String(timeout)}`);
    const journalMode = String(database.pragma("journal_mode", {simple: true})).toLowerCase();
    if (journalMode !== "delete") {
      throw new CommonsError("SQLite maintenance mutex must use the delete journal mode", {
        code: "invalid_maintenance_lock_journal",
        details: {path, journal_mode: journalMode},
      });
    }
    guarded.verify();
    beginLock(database, mode);
    guarded.verify();
  } catch (error: unknown) {
    database.close();
    if (["SQLITE_BUSY", "SQLITE_LOCKED"].includes(errorCode(error) ?? "")) {
      throw new CommonsError("SQLite maintenance is already in progress", {
        code: "sqlite_maintenance_busy",
        details: {database_path: databasePath, lock_path: path, mode},
        remediation:
          "Stop the Relay before restore, or wait for the current maintenance operation to finish.",
        cause: error,
      });
    }
    throw error;
  }

  let closed = false;
  return {
    path,
    close: () => {
      if (closed) return;
      closed = true;
      try {
        guarded.verify();
        database.exec("ROLLBACK");
      } finally {
        database.close();
      }
    },
  };
}
