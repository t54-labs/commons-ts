import Database from "better-sqlite3";
import {randomUUID} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {isPermissionError} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";

export interface SqliteBackupResult {
  source: string;
  destination: string;
  integrity_check: "ok";
}

export type SqliteBackupFaultBoundary =
  | "after-copy"
  | "after-prepare"
  | "before-publish";

export type SqliteBackupFaultInjector = (boundary: SqliteBackupFaultBoundary) => void;

export interface SqliteBackupOptions {
  faultInjector?: SqliteBackupFaultInjector;
}

export interface AtomicSqliteBackupOptions extends SqliteBackupOptions {
  source: string;
  destination: string;
  copyTo(path: string): Promise<unknown>;
  prepare?(database: Database.Database): void;
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function setPrivateFileMode(path: string): void {
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function ensureDestinationDirectory(path: string): void {
  const created = mkdirSync(path, {mode: 0o700, recursive: true});
  if (created === undefined) return;
  try {
    chmodSync(path, 0o700);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
}

function sameFile(left: string, right: string): boolean {
  if (resolve(left) === resolve(right)) return true;
  if (!existsSync(left) || !existsSync(right)) return false;
  try {
    if (realpathSync.native(left) === realpathSync.native(right)) return true;
    const leftMetadata = statSync(left);
    const rightMetadata = statSync(right);
    return leftMetadata.dev === rightMetadata.dev && leftMetadata.ino === rightMetadata.ino;
  } catch {
    return false;
  }
}

function syncFile(path: string): void {
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

function syncDirectory(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY);
    fsyncSync(descriptor);
  } catch (error: unknown) {
    if (!["EACCES", "EINVAL", "ENOTSUP", "EPERM"].includes(nodeErrorCode(error) ?? "")) {
      throw error;
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function removeTemporaryDatabase(path: string): void {
  for (const candidate of [path, `${path}-wal`, `${path}-shm`]) {
    rmSync(candidate, {force: true});
  }
}

function verifyIntegrity(database: Database.Database): void {
  const integrity = String(database.pragma("integrity_check", {simple: true}));
  if (integrity !== "ok") {
    throw new CommonsError(`SQLite backup integrity check failed: ${integrity}`, {
      code: "backup_integrity_failed",
    });
  }
}

export async function replaceSqliteBackupAtomically(
  options: AtomicSqliteBackupOptions,
): Promise<SqliteBackupResult> {
  if (sameFile(options.source, options.destination)) {
    throw new CommonsError("SQLite backup destination must differ from its source", {
      code: "backup_destination_conflict",
      details: {source: options.source, destination: options.destination},
    });
  }
  const parent = dirname(options.destination);
  ensureDestinationDirectory(parent);
  const temporary = join(
    parent,
    `.${basename(options.destination)}.${String(process.pid)}.${randomUUID()}.tmp`,
  );
  try {
    await options.copyTo(temporary);
    setPrivateFileMode(temporary);
    options.faultInjector?.("after-copy");

    const backup = new Database(temporary, {fileMustExist: true});
    try {
      verifyIntegrity(backup);
      options.prepare?.(backup);
      if (options.prepare) backup.pragma("wal_checkpoint(TRUNCATE)");
      verifyIntegrity(backup);
    } finally {
      backup.close();
    }
    options.faultInjector?.("after-prepare");

    const verification = new Database(temporary, {readonly: true, fileMustExist: true});
    try {
      verifyIntegrity(verification);
    } finally {
      verification.close();
    }
    setPrivateFileMode(temporary);
    syncFile(temporary);
    options.faultInjector?.("before-publish");
    renameSync(temporary, options.destination);
    syncDirectory(parent);
    return {
      source: options.source,
      destination: options.destination,
      integrity_check: "ok",
    };
  } finally {
    removeTemporaryDatabase(temporary);
  }
}

export async function backupSqliteDatabase(
  source: string,
  destination: string,
  options: SqliteBackupOptions = {},
): Promise<SqliteBackupResult> {
  const database = new Database(source, {readonly: true, fileMustExist: true, timeout: 5_000});
  try {
    return await replaceSqliteBackupAtomically({
      source,
      destination,
      copyTo: (path) => database.backup(path),
      ...options,
    });
  } finally {
    database.close();
  }
}
