import Database from "better-sqlite3";
import {randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {ensurePrivateDirectory} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import type {PrivateSqliteDatabase} from "../process/private-sqlite.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";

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

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function currentUserOwns(entry: Stats): boolean {
  return typeof process.getuid !== "function" || entry.uid === process.getuid();
}

function privateMode(entry: Stats): boolean {
  return typeof process.getuid !== "function" || (entry.mode & 0o077) === 0;
}

function unsafeBackupPath(path: string, reason: string): never {
  throw new CommonsError(`unsafe SQLite backup path: ${path} (${reason})`, {
    code: "unsafe_backup_destination",
    details: {path, reason},
    remediation: "Use a private current-user-owned directory and a regular single-link file.",
  });
}

function privateDestinationParent(path: string): Stats {
  try {
    ensurePrivateDirectory(path);
  } catch (error: unknown) {
    throw new CommonsError(`unsafe SQLite backup path: ${path} (parent is unsafe)`, {
      code: "unsafe_backup_destination",
      details: {path, reason: "parent is unsafe"},
      remediation: "Use a private current-user-owned directory for SQLite backups.",
      cause: error,
    });
  }
  const metadata = lstatSync(path);
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || !currentUserOwns(metadata)
    || !privateMode(metadata)
  ) {
    return unsafeBackupPath(path, "parent is not a private owned directory");
  }
  return metadata;
}

function verifyParent(path: string, expected: Stats): void {
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch {
    return unsafeBackupPath(path, "parent disappeared during backup publication");
  }
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || !sameIdentity(metadata, expected)
    || !currentUserOwns(metadata)
    || !privateMode(metadata)
  ) {
    return unsafeBackupPath(path, "parent was replaced during backup publication");
  }
}

function verifyExistingDestination(
  path: string,
  parent: Stats,
): PrivateSqliteDatabase | null {
  verifyParent(dirname(path), parent);
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    return unsafeBackupPath(path, "destination cannot be inspected");
  }
  if (
    metadata.isSymbolicLink()
    || !metadata.isFile()
    || metadata.nlink !== 1
    || !currentUserOwns(metadata)
  ) {
    return unsafeBackupPath(path, "destination is not a private owned single-link file");
  }
  const guarded = openPrivateSqliteDatabase(
    path,
    {readonly: true, fileMustExist: true},
    "SQLite backup destination database",
  );
  guarded.database.close();
  guarded.verify();
  return guarded;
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

function syncFile(path: string, guard: PrivateSqliteDatabase): void {
  guard.verify();
  const descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
  guard.verify();
}

function syncDirectory(path: string, expected: Stats): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (!opened.isDirectory() || !sameIdentity(opened, expected)) {
      return unsafeBackupPath(path, "parent changed before directory synchronization");
    }
    fsyncSync(descriptor);
  } catch (error: unknown) {
    if (!["EACCES", "EINVAL", "ENOTSUP", "EPERM"].includes(nodeErrorCode(error) ?? "")) {
      throw error;
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function removeTemporaryDatabase(
  path: string,
  parent: Stats | null,
  guard: PrivateSqliteDatabase | null,
): void {
  if (parent === null) return;
  try {
    verifyParent(dirname(path), parent);
    if (guard) {
      guard.verify();
    } else if (existsSync(path)) {
      const metadata = lstatSync(path);
      if (
        metadata.isSymbolicLink()
        || !metadata.isFile()
        || metadata.nlink !== 1
        || !currentUserOwns(metadata)
      ) {
        return;
      }
    }
  } catch {
    return;
  }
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
  const parentIdentity = privateDestinationParent(parent);
  verifyExistingDestination(options.destination, parentIdentity);
  const temporary = join(
    parent,
    `.${basename(options.destination)}.${String(process.pid)}.${randomUUID()}.tmp`,
  );
  let temporaryGuard: PrivateSqliteDatabase | null = null;
  try {
    await options.copyTo(temporary);
    temporaryGuard = openPrivateSqliteDatabase(
      temporary,
      {fileMustExist: true},
      "SQLite backup temporary database",
    );
    const backup = temporaryGuard.database;
    try {
      options.faultInjector?.("after-copy");
      verifyIntegrity(backup);
      options.prepare?.(backup);
      if (options.prepare) backup.pragma("wal_checkpoint(TRUNCATE)");
      verifyIntegrity(backup);
    } finally {
      backup.close();
    }
    options.faultInjector?.("after-prepare");

    temporaryGuard.verify();
    const verification = openPrivateSqliteDatabase(
      temporary,
      {readonly: true, fileMustExist: true},
      "SQLite backup verification database",
    );
    try {
      verifyIntegrity(verification.database);
    } finally {
      verification.database.close();
    }
    temporaryGuard.verify();
    syncFile(temporary, temporaryGuard);
    options.faultInjector?.("before-publish");
    verifyParent(parent, parentIdentity);
    temporaryGuard.verify();
    const destinationGuard = verifyExistingDestination(options.destination, parentIdentity);
    destinationGuard?.verify();
    renameSync(temporary, options.destination);
    temporaryGuard.verify(options.destination);
    syncDirectory(parent, parentIdentity);
    return {
      source: options.source,
      destination: options.destination,
      integrity_check: "ok",
    };
  } finally {
    removeTemporaryDatabase(temporary, parentIdentity, temporaryGuard);
  }
}

export async function backupSqliteDatabase(
  source: string,
  destination: string,
  options: SqliteBackupOptions = {},
): Promise<SqliteBackupResult> {
  if (sameFile(source, destination)) {
    throw new CommonsError("SQLite backup destination must differ from its source", {
      code: "backup_destination_conflict",
      details: {source, destination},
    });
  }
  const sourceGuard = openPrivateSqliteDatabase(
    source,
    {readonly: true, fileMustExist: true, timeout: 5_000},
    "SQLite backup source database",
  );
  const database = sourceGuard.database;
  try {
    sourceGuard.verify();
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
