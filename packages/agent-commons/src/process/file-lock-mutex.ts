import Database from "better-sqlite3";
import {openPrivateSqliteDatabase} from "./private-sqlite.js";

export function withFileLockAcquisitionMutex<T>(
  path: string,
  action: () => T,
  timeoutMilliseconds = 5_000,
): T {
  const guarded = openPrivateSqliteDatabase(
    path,
    {timeout: timeoutMilliseconds},
    "file-lock mutex database",
  );
  const database: Database.Database = guarded.database;
  try {
    guarded.verify();
    database.pragma(`busy_timeout = ${String(timeoutMilliseconds)}`);
    database.exec("BEGIN IMMEDIATE");
    let committed = false;
    try {
      const result = action();
      guarded.verify();
      database.exec("COMMIT");
      committed = true;
      guarded.verify();
      return result;
    } catch (error: unknown) {
      if (!committed) database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}
