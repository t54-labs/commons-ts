import Database from "better-sqlite3";
import {chmodSync, mkdirSync, rmSync} from "node:fs";
import {dirname} from "node:path";
import {isPermissionError} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";

export interface SqliteBackupResult {
  source: string;
  destination: string;
  integrity_check: "ok";
}

export async function backupSqliteDatabase(
  source: string,
  destination: string,
): Promise<SqliteBackupResult> {
  mkdirSync(dirname(destination), {mode: 0o700, recursive: true});
  try {
    chmodSync(dirname(destination), 0o700);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
  const database = new Database(source, {readonly: true, fileMustExist: true, timeout: 5_000});
  try {
    await database.backup(destination);
  } catch (error: unknown) {
    rmSync(destination, {force: true});
    throw error;
  } finally {
    database.close();
  }
  try {
    chmodSync(destination, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
  let verification: Database.Database | null = null;
  let integrity: string;
  try {
    verification = new Database(destination, {readonly: true, fileMustExist: true});
    integrity = String(verification.pragma("integrity_check", {simple: true}));
  } catch (error: unknown) {
    rmSync(destination, {force: true});
    throw error;
  } finally {
    verification?.close();
  }
  if (integrity !== "ok") {
    rmSync(destination, {force: true});
    throw new CommonsError(`SQLite backup integrity check failed: ${integrity}`, {
      code: "backup_integrity_failed",
    });
  }
  return {source, destination, integrity_check: "ok"};
}
