import Database from "better-sqlite3";
import {chmodSync, lstatSync, type Stats} from "node:fs";
import {dirname} from "node:path";
import {ensurePrivateDirectory} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";

export interface PrivateSqliteOpenOptions {
  timeout?: number;
  readonly?: boolean;
  fileMustExist?: boolean;
}

export interface PrivateSqliteDatabase {
  database: Database.Database;
  verify(pathOverride?: string): void;
}

interface SqlitePathIdentity {
  file: Stats;
  parent: Stats;
}

const SQLITE_SIDECARS = ["-journal", "-wal", "-shm"] as const;
const sqliteSidecarRetrySignal = new Int32Array(
  new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT),
);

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

function unsafeSqlitePath(path: string, label: string, reason: string): never {
  throw new CommonsError(`unsafe ${label}: ${path} (${reason})`, {
    code: "unsafe_sqlite_database_path",
    details: {path, reason},
    remediation:
      "Use a current-user-owned private directory and a regular single-link SQLite file.",
  });
}

function parentMetadata(path: string, label: string): Stats {
  const parent = dirname(path);
  ensurePrivateDirectory(parent);
  let metadata: Stats;
  try {
    metadata = lstatSync(parent);
  } catch {
    return unsafeSqlitePath(parent, label, "parent is unavailable");
  }
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || !currentUserOwns(metadata)
    || !privateMode(metadata)
  ) {
    return unsafeSqlitePath(parent, label, "parent is not a private owned directory");
  }
  return metadata;
}

function inspectFile(path: string, label: string, allowMissing: boolean): Stats | null {
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch (error: unknown) {
    if (allowMissing && nodeErrorCode(error) === "ENOENT") return null;
    return unsafeSqlitePath(path, label, "file cannot be inspected");
  }
  if (metadata.isSymbolicLink()) {
    return unsafeSqlitePath(path, label, "existing path is a symbolic link");
  }
  if (!metadata.isFile()) {
    return unsafeSqlitePath(path, label, "existing path is not a regular file");
  }
  if (metadata.nlink === 0) {
    return unsafeSqlitePath(path, label, "existing path is being unlinked");
  }
  if (metadata.nlink !== 1) {
    return unsafeSqlitePath(path, label, "existing path has an unsafe hard-link count");
  }
  if (!currentUserOwns(metadata)) {
    return unsafeSqlitePath(path, label, "existing path is not owned by the current user");
  }
  return metadata;
}

function normalizeAndBindFile(
  path: string,
  label: string,
  expectedParent: Stats,
  expectedFile?: Stats,
): Stats {
  const before = inspectFile(path, label, false);
  if (before === null) return unsafeSqlitePath(path, label, "database disappeared after open");
  if (expectedFile && !sameIdentity(expectedFile, before)) {
    return unsafeSqlitePath(path, label, "file changed while it was being opened");
  }
  try {
    chmodSync(path, 0o600);
  } catch (error: unknown) {
    if (!currentUserOwns(before) || !["EACCES", "EPERM"].includes(nodeErrorCode(error) ?? "")) {
      throw error;
    }
  }
  let fileAfter: Stats;
  let parentAfter: Stats;
  try {
    fileAfter = lstatSync(path);
    parentAfter = lstatSync(dirname(path));
  } catch {
    return unsafeSqlitePath(path, label, "path changed while it was being validated");
  }
  if (
    fileAfter.isSymbolicLink()
    || !fileAfter.isFile()
    || fileAfter.nlink !== 1
    || !sameIdentity(before, fileAfter)
    || !sameIdentity(expectedParent, parentAfter)
    || parentAfter.isSymbolicLink()
    || !parentAfter.isDirectory()
    || !currentUserOwns(parentAfter)
    || !privateMode(parentAfter)
    || !currentUserOwns(fileAfter)
    || !privateMode(fileAfter)
  ) {
    return unsafeSqlitePath(path, label, "file or parent identity is unsafe");
  }
  return fileAfter;
}

function verifyOptionalSidecar(path: string, label: string, expectedParent: Stats): void {
  const retryableReasons = new Set([
    "existing path is not a safe SQLite file",
    "file cannot be inspected",
    "file changed while it was being opened",
    "path changed while it was being validated",
    "file or parent identity is unsafe",
  ]);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const before = inspectFile(path, label, true);
      if (before === null) return;
      normalizeAndBindFile(path, label, expectedParent, before);
      return;
    } catch (error: unknown) {
      if (nodeErrorCode(error) === "ENOENT") return;
      const reason = error instanceof CommonsError ? String(error.details["reason"] ?? "") : "";
      // A zero-link sidecar is an inode SQLite has already unlinked. It cannot
      // be reached by a later open and is equivalent to an absent optional file.
      if (reason === "existing path is being unlinked") return;
      if (!retryableReasons.has(reason) || attempt === 7) throw error;
      Atomics.wait(sqliteSidecarRetrySignal, 0, 0, 1);
    }
  }
}

function verifyIdentity(path: string, label: string, expected: SqlitePathIdentity): void {
  const file = normalizeAndBindFile(path, label, expected.parent, expected.file);
  if (!sameIdentity(expected.file, file)) {
    return unsafeSqlitePath(path, label, "database or parent was replaced after open");
  }
  for (const suffix of SQLITE_SIDECARS) {
    verifyOptionalSidecar(`${path}${suffix}`, `${label} ${suffix.slice(1)} sidecar`, expected.parent);
  }
}

export function openPrivateSqliteDatabase(
  path: string,
  options: PrivateSqliteOpenOptions = {},
  label = "Commons SQLite database",
): PrivateSqliteDatabase {
  const parent = parentMetadata(path, label);
  const before = inspectFile(path, label, true);
  if (before === null && options.fileMustExist === true) {
    return unsafeSqlitePath(path, label, "database does not exist");
  }
  for (const suffix of SQLITE_SIDECARS) {
    verifyOptionalSidecar(`${path}${suffix}`, `${label} ${suffix.slice(1)} sidecar`, parent);
  }
  let database: Database.Database | null = null;
  try {
    database = new Database(path, options);
    const file = normalizeAndBindFile(path, label, parent, before ?? undefined);
    const identity = {file, parent};
    for (const suffix of SQLITE_SIDECARS) {
      verifyOptionalSidecar(`${path}${suffix}`, `${label} ${suffix.slice(1)} sidecar`, parent);
    }
    return {
      database,
      verify: (pathOverride = path) => verifyIdentity(pathOverride, label, identity),
    };
  } catch (error: unknown) {
    database?.close();
    throw error;
  }
}
