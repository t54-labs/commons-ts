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

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function unsafeMutexPath(path: string): never {
  throw new Error(`unsafe file-lock mutex database: ${path}`);
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function setPrivateMode(descriptor: number): void {
  try {
    fchmodSync(descriptor, 0o600);
  } catch (error: unknown) {
    if (!["EACCES", "EPERM"].includes(nodeErrorCode(error) ?? "")) throw error;
  }
}

function validateMutexDatabase(path: string): Stats {
  const parent = dirname(path);
  let parentMetadata: Stats;
  try {
    parentMetadata = lstatSync(parent);
  } catch {
    return unsafeMutexPath(parent);
  }
  if (parentMetadata.isSymbolicLink() || !parentMetadata.isDirectory()) {
    return unsafeMutexPath(parent);
  }

  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
    } catch (error: unknown) {
      if (nodeErrorCode(error) !== "ENOENT") return unsafeMutexPath(path);
      try {
        descriptor = openSync(
          path,
          constants.O_CREAT
            | constants.O_EXCL
            | constants.O_RDWR
            | (constants.O_NOFOLLOW ?? 0),
          0o600,
        );
      } catch (error: unknown) {
        if (nodeErrorCode(error) !== "EEXIST") return unsafeMutexPath(path);
        try {
          descriptor = openSync(path, constants.O_RDWR | (constants.O_NOFOLLOW ?? 0));
        } catch {
          return unsafeMutexPath(path);
        }
      }
    }
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.nlink !== 1) return unsafeMutexPath(path);
    setPrivateMode(descriptor);
    return metadata;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function withFileLockAcquisitionMutex<T>(
  path: string,
  action: () => T,
  timeoutMilliseconds = 5_000,
): T {
  const expected = validateMutexDatabase(path);
  const database = new Database(path, {timeout: timeoutMilliseconds});
  try {
    const opened = lstatSync(path);
    if (
      opened.isSymbolicLink()
      || !opened.isFile()
      || opened.nlink !== 1
      || !sameIdentity(expected, opened)
    ) {
      return unsafeMutexPath(path);
    }
    database.pragma(`busy_timeout = ${String(timeoutMilliseconds)}`);
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = action();
      database.exec("COMMIT");
      return result;
    } catch (error: unknown) {
      database.exec("ROLLBACK");
      throw error;
    }
  } finally {
    database.close();
  }
}
