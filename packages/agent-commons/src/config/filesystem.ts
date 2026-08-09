import {randomUUID} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join} from "node:path";
import {CommonsError} from "../contracts/index.js";

export type AtomicFileWriteFaultBoundary = "after-write" | "before-publish";

export type AtomicFileWriteFaultInjector = (
  boundary: AtomicFileWriteFaultBoundary,
) => void;

export interface AtomicPrivateFileOptions {
  processId?: number;
  faultInjector?: AtomicFileWriteFaultInjector;
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

export function isPermissionError(error: unknown): boolean {
  const code = nodeErrorCode(error);
  return code === "EACCES" || code === "EPERM";
}

function unsafeConfigurationDirectory(path: string): never {
  throw new CommonsError(`unsafe Commons configuration directory: ${path}`, {
    code: "unsafe_config_directory",
    details: {path},
  });
}

function unsafeConfigurationFile(path: string): never {
  throw new CommonsError(`unsafe Commons configuration file: ${path}`, {
    code: "unsafe_config_file",
    details: {path},
  });
}

export function ensurePrivateDirectory(path: string): void {
  mkdirSync(path, {mode: 0o700, recursive: true});
  let metadata;
  try {
    metadata = lstatSync(path);
  } catch {
    return unsafeConfigurationDirectory(path);
  }
  if (
    metadata.isSymbolicLink()
    || !metadata.isDirectory()
    || (typeof process.getuid === "function" && metadata.uid !== process.getuid())
  ) {
    return unsafeConfigurationDirectory(path);
  }
  try {
    chmodSync(path, 0o700);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
  metadata = lstatSync(path);
  if (typeof process.getuid === "function" && (metadata.mode & 0o077) !== 0) {
    return unsafeConfigurationDirectory(path);
  }
}

function syncDirectory(path: string): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    fsyncSync(descriptor);
  } catch (error: unknown) {
    if (!["EACCES", "EINVAL", "ENOTSUP", "EPERM"].includes(nodeErrorCode(error) ?? "")) {
      throw error;
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function preparePrivateTemporaryFile(
  path: string,
  content: string,
  options: AtomicPrivateFileOptions,
): string {
  const parent = dirname(path);
  ensurePrivateDirectory(parent);
  const temporary = join(
    parent,
    `.${basename(path)}.${String(options.processId ?? process.pid)}.${randomUUID()}.tmp`,
  );
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT
        | constants.O_EXCL
        | constants.O_WRONLY
        | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, content, "utf8");
    try {
      fchmodSync(descriptor, 0o600);
    } catch (error: unknown) {
      if (!isPermissionError(error)) throw error;
    }
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile()
      || metadata.nlink !== 1
      || (typeof process.getuid === "function" && metadata.uid !== process.getuid())
      || (typeof process.getuid === "function" && (metadata.mode & 0o077) !== 0)
    ) {
      return unsafeConfigurationFile(temporary);
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    options.faultInjector?.("after-write");
    return temporary;
  } catch (error: unknown) {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporary, {force: true});
    throw error;
  }
}

export function writePrivateFileAtomically(
  path: string,
  content: string,
  options: AtomicPrivateFileOptions = {},
): void {
  const temporary = preparePrivateTemporaryFile(path, content, options);
  try {
    options.faultInjector?.("before-publish");
    renameSync(temporary, path);
    syncDirectory(dirname(path));
  } finally {
    rmSync(temporary, {force: true});
  }
}

export function createPrivateFileAtomically(
  path: string,
  content: string,
  options: AtomicPrivateFileOptions = {},
): boolean {
  const temporary = preparePrivateTemporaryFile(path, content, options);
  try {
    options.faultInjector?.("before-publish");
    try {
      linkSync(temporary, path);
    } catch (error: unknown) {
      if (nodeErrorCode(error) === "EEXIST") return false;
      throw error;
    }
    syncDirectory(dirname(path));
    return true;
  } finally {
    rmSync(temporary, {force: true});
  }
}
