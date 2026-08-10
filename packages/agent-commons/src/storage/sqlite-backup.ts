import Database from "better-sqlite3";
import {createHash, randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {
  ensurePrivateDirectory,
  readBoundedTextFile,
  writePrivateFileAtomically,
} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import type {PrivateSqliteDatabase} from "../process/private-sqlite.js";
import {openPrivateSqliteDatabase} from "../process/private-sqlite.js";
import {openSqliteMaintenanceLock} from "./sqlite-maintenance-lock.js";

export interface SqliteBackupResult {
  source: string;
  destination: string;
  generation: string;
  database_sha256: string;
  size_bytes: number;
  integrity_check: "ok";
}

export interface SqliteBackupManifest {
  format: "agent-commons-sqlite-backup";
  version: 1;
  generation: string;
  database_sha256: string;
  size_bytes: number;
}

export interface ResolvedSqliteBackup {
  manifest: SqliteBackupManifest;
  manifest_path: string;
  generation_path: string;
}

export interface SqliteRestoreResult {
  source: string;
  generation: string;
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

export interface SqliteRestoreOptions extends SqliteBackupOptions {
  maintenanceLockTimeoutMilliseconds?: number;
}

export interface AtomicSqliteBackupOptions extends SqliteBackupOptions {
  source: string;
  destination: string;
  copyTo(path: string): Promise<unknown>;
  prepare?(database: Database.Database): void;
}

const SQLITE_BACKUP_FORMAT = "agent-commons-sqlite-backup" as const;
const SQLITE_BACKUP_VERSION = 1 as const;
const SQLITE_BACKUP_MANIFEST_MAXIMUM_BYTES = 16 * 1024;
const SQLITE_BACKUP_GENERATION_PATTERN =
  /^generation-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.sqlite3$/u;
const SQLITE_SIDECARS = ["-journal", "-wal", "-shm"] as const;

function backupGenerationDirectory(manifestPath: string): string {
  return `${manifestPath}.generations`;
}

function parseBackupManifest(path: string, value: string): SqliteBackupManifest {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch (error: unknown) {
    throw new CommonsError(`SQLite backup manifest is invalid JSON: ${path}`, {
      code: "invalid_backup_manifest",
      details: {path},
      cause: error,
    });
  }
  if (
    parsed === null
    || typeof parsed !== "object"
    || (parsed as {format?: unknown}).format !== SQLITE_BACKUP_FORMAT
    || (parsed as {version?: unknown}).version !== SQLITE_BACKUP_VERSION
    || typeof (parsed as {generation?: unknown}).generation !== "string"
    || !SQLITE_BACKUP_GENERATION_PATTERN.test(
      String((parsed as {generation?: unknown}).generation),
    )
    || typeof (parsed as {database_sha256?: unknown}).database_sha256 !== "string"
    || !/^[0-9a-f]{64}$/u.test(
      String((parsed as {database_sha256?: unknown}).database_sha256),
    )
    || !Number.isSafeInteger((parsed as {size_bytes?: unknown}).size_bytes)
    || Number((parsed as {size_bytes?: unknown}).size_bytes) <= 0
  ) {
    throw new CommonsError(`SQLite backup manifest has an unsupported shape: ${path}`, {
      code: "invalid_backup_manifest",
      details: {path},
    });
  }
  return parsed as SqliteBackupManifest;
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

function existingPrivateDirectory(path: string): Stats {
  let metadata: Stats;
  try {
    metadata = lstatSync(path);
  } catch {
    return unsafeBackupPath(path, "directory is unavailable");
  }
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || !currentUserOwns(metadata)
    || !privateMode(metadata)
  ) {
    return unsafeBackupPath(path, "directory is not a private owned directory");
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

function digestPrivateFile(
  path: string,
  expectedParent: Stats,
): {database_sha256: string; size_bytes: number} {
  verifyParent(dirname(path), expectedParent);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || opened.nlink !== 1
      || !currentUserOwns(opened)
      || !privateMode(opened)
    ) {
      return unsafeBackupPath(path, "generation is not a private owned single-link file");
    }
    const digest = createHash("sha256");
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let sizeBytes = 0;
    for (;;) {
      const count = readSync(descriptor, chunk, 0, chunk.byteLength, null);
      if (count === 0) break;
      digest.update(chunk.subarray(0, count));
      sizeBytes += count;
    }
    const afterRead = fstatSync(descriptor);
    const pathAfter = lstatSync(path);
    if (
      !sameIdentity(opened, afterRead)
      || !sameIdentity(opened, pathAfter)
      || afterRead.size !== sizeBytes
      || pathAfter.isSymbolicLink()
      || !pathAfter.isFile()
      || pathAfter.nlink !== 1
      || !currentUserOwns(pathAfter)
      || !privateMode(pathAfter)
    ) {
      return unsafeBackupPath(path, "generation changed while it was being hashed");
    }
    verifyParent(dirname(path), expectedParent);
    return {database_sha256: digest.digest("hex"), size_bytes: sizeBytes};
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    return unsafeBackupPath(path, "generation cannot be read safely");
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function verifyBackupGeneration(
  path: string,
  expectedParent: Stats,
): {database_sha256: string; size_bytes: number} {
  const before = digestPrivateFile(path, expectedParent);
  const guarded = openPrivateSqliteDatabase(
    path,
    {readonly: true, fileMustExist: true},
    "SQLite backup generation database",
  );
  try {
    verifyIntegrity(guarded.database);
  } finally {
    guarded.database.close();
  }
  guarded.verify();
  const after = digestPrivateFile(path, expectedParent);
  if (
    before.database_sha256 !== after.database_sha256
    || before.size_bytes !== after.size_bytes
  ) {
    return unsafeBackupPath(path, "generation changed during integrity verification");
  }
  return after;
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
      guard.verify(path);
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
  for (const candidate of [path, ...SQLITE_SIDECARS.map((suffix) => `${path}${suffix}`)]) {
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

export function resolveSqliteBackupGeneration(manifestPath: string): ResolvedSqliteBackup {
  const raw = readBoundedTextFile(manifestPath, {
    maximumBytes: SQLITE_BACKUP_MANIFEST_MAXIMUM_BYTES,
    followSymbolicLinks: false,
    requireCurrentUser: true,
    requireSafeParent: true,
    requireSingleLink: true,
    forbiddenModeBits: 0o077,
    label: "SQLite backup manifest",
    tooLargeCode: "invalid_backup_manifest",
    unsafeCode: "unsafe_backup_destination",
    unreadableCode: "invalid_backup_manifest",
  });
  if (raw === null) {
    throw new CommonsError(`SQLite backup manifest is missing: ${manifestPath}`, {
      code: "backup_manifest_missing",
      details: {path: manifestPath},
    });
  }
  const manifest = parseBackupManifest(manifestPath, raw);
  const generationDirectory = backupGenerationDirectory(manifestPath);
  const generationParent = existingPrivateDirectory(generationDirectory);
  const generationPath = join(generationDirectory, manifest.generation);
  const observed = verifyBackupGeneration(generationPath, generationParent);
  if (
    observed.database_sha256 !== manifest.database_sha256
    || observed.size_bytes !== manifest.size_bytes
  ) {
    throw new CommonsError(`SQLite backup generation does not match its manifest: ${manifestPath}`, {
      code: "backup_generation_mismatch",
      details: {path: manifestPath, generation: manifest.generation},
      remediation: "Restore a different verified backup generation.",
    });
  }
  return {
    manifest,
    manifest_path: manifestPath,
    generation_path: generationPath,
  };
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
  if (existsSync(options.destination)) resolveSqliteBackupGeneration(options.destination);
  const generationDirectory = backupGenerationDirectory(options.destination);
  const generationParentIdentity = privateDestinationParent(generationDirectory);
  const generationName = `generation-${randomUUID()}.sqlite3`;
  const generationPath = join(generationDirectory, generationName);
  const temporary = join(
    generationDirectory,
    `.${generationName}.${String(process.pid)}.${randomUUID()}.tmp`,
  );
  let temporaryGuard: PrivateSqliteDatabase | null = null;
  let generationPublished = false;
  let manifestPublished = false;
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
    verifyParent(parent, parentIdentity);
    verifyParent(generationDirectory, generationParentIdentity);
    temporaryGuard.verify();
    renameSync(temporary, generationPath);
    temporaryGuard.verify(generationPath);
    syncDirectory(generationDirectory, generationParentIdentity);
    generationPublished = true;
    const digest = verifyBackupGeneration(generationPath, generationParentIdentity);
    const manifest: SqliteBackupManifest = {
      format: SQLITE_BACKUP_FORMAT,
      version: SQLITE_BACKUP_VERSION,
      generation: generationName,
      database_sha256: digest.database_sha256,
      size_bytes: digest.size_bytes,
    };
    options.faultInjector?.("before-publish");
    verifyParent(parent, parentIdentity);
    verifyParent(generationDirectory, generationParentIdentity);
    temporaryGuard.verify(generationPath);
    writePrivateFileAtomically(options.destination, `${canonicalJson(manifest)}\n`);
    manifestPublished = true;
    syncDirectory(parent, parentIdentity);
    return {
      source: options.source,
      destination: options.destination,
      generation: generationPath,
      database_sha256: digest.database_sha256,
      size_bytes: digest.size_bytes,
      integrity_check: "ok",
    };
  } finally {
    removeTemporaryDatabase(temporary, generationParentIdentity, temporaryGuard);
    if (generationPublished && !manifestPublished) {
      removeTemporaryDatabase(generationPath, generationParentIdentity, temporaryGuard);
    }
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

function assertRestoreDestinationHasNoSidecars(path: string, parent: Stats): void {
  verifyParent(dirname(path), parent);
  for (const suffix of SQLITE_SIDECARS) {
    const sidecar = `${path}${suffix}`;
    try {
      lstatSync(sidecar);
    } catch (error: unknown) {
      if (nodeErrorCode(error) === "ENOENT") continue;
      return unsafeBackupPath(sidecar, "restore sidecar cannot be inspected");
    }
    throw new CommonsError(`SQLite restore destination is not quiescent: ${sidecar}`, {
      code: "restore_destination_not_quiescent",
      details: {path, sidecar},
      remediation:
        "Stop every process using the destination, allow SQLite to close cleanly, and retry. "
        + "Never delete a live WAL or SHM file to force a restore.",
    });
  }
}

function quiesceRestoreDestination(
  path: string,
  parent: Stats,
): PrivateSqliteDatabase | null {
  verifyParent(dirname(path), parent);
  if (!existsSync(path)) {
    assertRestoreDestinationHasNoSidecars(path, parent);
    return null;
  }
  const guarded = openPrivateSqliteDatabase(
    path,
    {fileMustExist: true, timeout: 0},
    "SQLite restore destination database",
  );
  try {
    const checkpoint = guarded.database.pragma("wal_checkpoint(TRUNCATE)") as Array<{
      busy?: unknown;
    }>;
    if (Number(checkpoint[0]?.busy ?? 0) !== 0) {
      throw new CommonsError(`SQLite restore destination is still busy: ${path}`, {
        code: "restore_destination_not_quiescent",
        details: {path},
        remediation: "Stop every process using the destination and retry the restore.",
      });
    }
    verifyIntegrity(guarded.database);
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw new CommonsError(`SQLite restore destination cannot be quiesced: ${path}`, {
      code: "restore_destination_not_quiescent",
      details: {path},
      remediation: "Stop every process using the destination and retry the restore.",
      cause: error,
    });
  } finally {
    guarded.database.close();
  }
  guarded.verify();
  assertRestoreDestinationHasNoSidecars(path, parent);
  return guarded;
}

async function restoreSqliteBackupUnlocked(
  sourceManifest: string,
  destination: string,
  options: SqliteRestoreOptions = {},
): Promise<SqliteRestoreResult> {
  const resolvedBackup = resolveSqliteBackupGeneration(sourceManifest);
  if (
    resolve(sourceManifest) === resolve(destination)
    || sameFile(resolvedBackup.generation_path, destination)
  ) {
    throw new CommonsError("SQLite restore destination must differ from its backup", {
      code: "restore_destination_conflict",
      details: {source: sourceManifest, destination},
    });
  }
  const parent = dirname(destination);
  const parentIdentity = privateDestinationParent(parent);
  const existingDestination = quiesceRestoreDestination(destination, parentIdentity);
  const temporary = join(
    parent,
    `.${basename(destination)}.${String(process.pid)}.${randomUUID()}.restore.tmp`,
  );
  let temporaryGuard: PrivateSqliteDatabase | null = null;
  const source = openPrivateSqliteDatabase(
    resolvedBackup.generation_path,
    {readonly: true, fileMustExist: true},
    "SQLite restore source generation",
  );
  try {
    await source.database.backup(temporary);
    temporaryGuard = openPrivateSqliteDatabase(
      temporary,
      {fileMustExist: true},
      "SQLite restore temporary database",
    );
    try {
      options.faultInjector?.("after-copy");
      verifyIntegrity(temporaryGuard.database);
      temporaryGuard.database.pragma("wal_checkpoint(TRUNCATE)");
      verifyIntegrity(temporaryGuard.database);
    } finally {
      temporaryGuard.database.close();
    }
    options.faultInjector?.("after-prepare");
    temporaryGuard.verify();
    syncFile(temporary, temporaryGuard);
    const verification = openPrivateSqliteDatabase(
      temporary,
      {readonly: true, fileMustExist: true},
      "SQLite restore verification database",
    );
    try {
      verifyIntegrity(verification.database);
    } finally {
      verification.database.close();
    }
    options.faultInjector?.("before-publish");
    verifyParent(parent, parentIdentity);
    assertRestoreDestinationHasNoSidecars(destination, parentIdentity);
    existingDestination?.verify();
    temporaryGuard.verify();
    renameSync(temporary, destination);
    temporaryGuard.verify(destination);
    syncDirectory(parent, parentIdentity);
    return {
      source: sourceManifest,
      generation: resolvedBackup.generation_path,
      destination,
      integrity_check: "ok",
    };
  } finally {
    source.database.close();
    removeTemporaryDatabase(temporary, parentIdentity, temporaryGuard);
  }
}

export async function restoreSqliteBackup(
  sourceManifest: string,
  destination: string,
  options: SqliteRestoreOptions = {},
): Promise<SqliteRestoreResult> {
  const maintenanceLock = openSqliteMaintenanceLock(
    destination,
    "exclusive",
    options.maintenanceLockTimeoutMilliseconds,
  );
  try {
    return await restoreSqliteBackupUnlocked(sourceManifest, destination, options);
  } finally {
    maintenanceLock.close();
  }
}
