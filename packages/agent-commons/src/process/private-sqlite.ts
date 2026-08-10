import Database from "better-sqlite3";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  type Stats,
} from "node:fs";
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

function validateOpenedFile(
  path: string,
  label: string,
  descriptor: number,
  expectedParent: Stats,
  expectedFile?: Stats,
): Stats {
  let opened = fstatSync(descriptor);
  if (!opened.isFile() || opened.nlink !== 1 || !currentUserOwns(opened)) {
    return unsafeSqlitePath(path, label, "file is not a current-user-owned single-link file");
  }
  if (expectedFile && !sameIdentity(expectedFile, opened)) {
    return unsafeSqlitePath(path, label, "file changed before its descriptor was opened");
  }
  try {
    fchmodSync(descriptor, 0o600);
  } catch (error: unknown) {
    if (!currentUserOwns(opened) || !["EACCES", "EPERM"].includes(nodeErrorCode(error) ?? "")) {
      throw error;
    }
  }
  opened = fstatSync(descriptor);
  let pathEntry: Stats;
  let parentEntry: Stats;
  try {
    pathEntry = lstatSync(path);
    parentEntry = lstatSync(dirname(path));
  } catch {
    return unsafeSqlitePath(path, label, "path changed while it was being validated");
  }
  if (
    pathEntry.isSymbolicLink()
    || !pathEntry.isFile()
    || pathEntry.nlink !== 1
    || !sameIdentity(opened, pathEntry)
    || !sameIdentity(expectedParent, parentEntry)
    || parentEntry.isSymbolicLink()
    || !parentEntry.isDirectory()
    || !currentUserOwns(parentEntry)
    || !privateMode(parentEntry)
    || !currentUserOwns(opened)
    || !privateMode(opened)
  ) {
    return unsafeSqlitePath(path, label, "file or parent identity is unsafe");
  }
  return opened;
}

function openGuardedFile(
  path: string,
  label: string,
  allowCreate: boolean,
): {descriptor: number; identity: SqlitePathIdentity} | null {
  const parent = parentMetadata(path, label);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let before: Stats | undefined;
    try {
      before = lstatSync(path);
    } catch (error: unknown) {
      if (nodeErrorCode(error) !== "ENOENT") {
        return unsafeSqlitePath(path, label, "file cannot be inspected");
      }
      if (!allowCreate) return null;
    }
    if (
      before
      && (
        before.isSymbolicLink()
        || !before.isFile()
        || before.nlink !== 1
        || !currentUserOwns(before)
      )
    ) {
      return unsafeSqlitePath(path, label, "existing path is not a safe SQLite file");
    }
    let descriptor: number;
    try {
      descriptor = openSync(
        path,
        before
          ? constants.O_RDWR | (constants.O_NOFOLLOW ?? 0)
          : constants.O_CREAT
            | constants.O_EXCL
            | constants.O_RDWR
            | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (error: unknown) {
      if (!before && nodeErrorCode(error) === "EEXIST") continue;
      if (!allowCreate && nodeErrorCode(error) === "ENOENT") return null;
      return unsafeSqlitePath(path, label, "file cannot be opened without following links");
    }
    try {
      const file = validateOpenedFile(path, label, descriptor, parent, before);
      return {descriptor, identity: {file, parent}};
    } catch (error: unknown) {
      closeSync(descriptor);
      throw error;
    }
  }
  return unsafeSqlitePath(path, label, "file changed repeatedly during creation");
}

function verifyOptionalSidecar(path: string, label: string): void {
  const retryableReasons = new Set([
    "file is not a current-user-owned single-link file",
    "file changed before its descriptor was opened",
    "path changed while it was being validated",
    "file or parent identity is unsafe",
  ]);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    try {
      const opened = openGuardedFile(path, label, false);
      if (!opened) return;
      closeSync(opened.descriptor);
      return;
    } catch (error: unknown) {
      const reason = error instanceof CommonsError ? String(error.details["reason"] ?? "") : "";
      if (!retryableReasons.has(reason) || attempt === 7) throw error;
    }
  }
}

function verifyIdentity(path: string, label: string, expected: SqlitePathIdentity): void {
  const opened = openGuardedFile(path, label, false);
  if (!opened) return unsafeSqlitePath(path, label, "database disappeared after open");
  try {
    if (
      !sameIdentity(expected.file, opened.identity.file)
      || !sameIdentity(expected.parent, opened.identity.parent)
    ) {
      return unsafeSqlitePath(path, label, "database or parent was replaced after open");
    }
  } finally {
    closeSync(opened.descriptor);
  }
  for (const suffix of SQLITE_SIDECARS) {
    verifyOptionalSidecar(`${path}${suffix}`, `${label} ${suffix.slice(1)} sidecar`);
  }
}

export function openPrivateSqliteDatabase(
  path: string,
  options: PrivateSqliteOpenOptions = {},
  label = "Commons SQLite database",
): PrivateSqliteDatabase {
  for (const suffix of SQLITE_SIDECARS) {
    verifyOptionalSidecar(`${path}${suffix}`, `${label} ${suffix.slice(1)} sidecar`);
  }
  const guarded = openGuardedFile(path, label, options.fileMustExist !== true);
  if (!guarded) return unsafeSqlitePath(path, label, "database could not be created");
  let database: Database.Database | null = null;
  try {
    database = new Database(path, options);
    verifyIdentity(path, label, guarded.identity);
  } catch (error: unknown) {
    database?.close();
    throw error;
  } finally {
    closeSync(guarded.descriptor);
  }
  return {
    database,
    verify: (pathOverride = path) => verifyIdentity(pathOverride, label, guarded.identity),
  };
}
