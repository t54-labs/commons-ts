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
  readSync,
  renameSync,
  rmSync,
  statSync,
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

export interface BoundedTextFileOptions {
  maximumBytes: number;
  allowMissing?: boolean;
  followSymbolicLinks?: boolean;
  requireCurrentUser?: boolean;
  requireSafeParent?: boolean;
  requireSingleLink?: boolean;
  forbiddenModeBits?: number;
  label?: string;
  tooLargeCode?: string;
  unsafeCode?: string;
  unreadableCode?: string;
}

export function readBoundedFileDescriptor(
  descriptor: number,
  maximumBytes: number,
): Buffer | null {
  if (!Number.isSafeInteger(maximumBytes) || maximumBytes < 0) {
    throw new CommonsError("file descriptor byte limit is invalid", {
      code: "invalid_file_read_limit",
      details: {maximum_bytes: maximumBytes},
    });
  }
  const chunks: Buffer[] = [];
  let bytesRead = 0;
  while (bytesRead <= maximumBytes) {
    const remaining = maximumBytes + 1 - bytesRead;
    const chunk = Buffer.allocUnsafe(Math.min(64 * 1024, remaining));
    const count = readSync(descriptor, chunk, 0, chunk.byteLength, null);
    if (count === 0) break;
    chunks.push(chunk.subarray(0, count));
    bytesRead += count;
  }
  return bytesRead <= maximumBytes ? Buffer.concat(chunks, bytesRead) : null;
}

export function readBoundedTextFileDescriptor(
  descriptor: number,
  maximumBytes: number,
): string | null {
  return readBoundedFileDescriptor(descriptor, maximumBytes)?.toString("utf8") ?? null;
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

export function readBoundedTextFile(
  path: string,
  options: BoundedTextFileOptions,
): string | null {
  const label = options.label ?? "Commons file";
  if (!Number.isSafeInteger(options.maximumBytes) || options.maximumBytes < 0) {
    throw new CommonsError(`${label} byte limit is invalid`, {
      code: "invalid_file_read_limit",
      details: {path, maximum_bytes: options.maximumBytes},
    });
  }
  const followSymbolicLinks = options.followSymbolicLinks ?? false;
  const requireCurrentUser = options.requireCurrentUser ?? true;
  const requireSafeParent = options.requireSafeParent ?? !followSymbolicLinks;
  const requireSingleLink = options.requireSingleLink ?? true;
  const unsafe = (details: Record<string, unknown> = {}): CommonsError =>
    new CommonsError(`${label} is unsafe: ${path}`, {
      code: options.unsafeCode ?? "unsafe_config_file",
      details: {path, ...details},
    });
  let parentBefore: ReturnType<typeof lstatSync> | null = null;
  if (requireSafeParent) {
    try {
      parentBefore = lstatSync(dirname(path));
    } catch (error: unknown) {
      if (nodeErrorCode(error) === "ENOENT" && options.allowMissing === true) return null;
      throw new CommonsError(`${label} cannot be read: ${path}`, {
        code: options.unreadableCode ?? "config_file_unreadable",
        details: {path},
        cause: error,
      });
    }
    if (
      parentBefore.isSymbolicLink()
      || !parentBefore.isDirectory()
      || (
        requireCurrentUser
        && typeof process.getuid === "function"
        && parentBefore.uid !== process.getuid()
      )
    ) {
      throw unsafe({parent: dirname(path)});
    }
  }
  let fileBefore: ReturnType<typeof lstatSync>;
  try {
    fileBefore = followSymbolicLinks ? statSync(path) : lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT" && options.allowMissing === true) return null;
    throw new CommonsError(`${label} cannot be read: ${path}`, {
      code: options.unreadableCode ?? "config_file_unreadable",
      details: {path},
      cause: error,
    });
  }
  if (
    !fileBefore.isFile()
    || (!followSymbolicLinks && fileBefore.isSymbolicLink())
  ) {
    throw unsafe();
  }
  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(
        path,
        constants.O_RDONLY
          | (constants.O_NONBLOCK ?? 0)
          | (followSymbolicLinks ? 0 : (constants.O_NOFOLLOW ?? 0)),
      );
    } catch (error: unknown) {
      const code = nodeErrorCode(error);
      if (code === "ENOENT" && options.allowMissing === true) return null;
      if (code === "ELOOP") {
        throw unsafe();
      }
      throw new CommonsError(`${label} cannot be read: ${path}`, {
        code: options.unreadableCode ?? "config_file_unreadable",
        details: {path},
        cause: error,
      });
    }
    const metadata = fstatSync(descriptor);
    let parentMatches = true;
    if (parentBefore !== null) {
      try {
        const parentAfter = lstatSync(dirname(path));
        parentMatches = !parentAfter.isSymbolicLink()
          && parentAfter.isDirectory()
          && parentAfter.dev === parentBefore.dev
          && parentAfter.ino === parentBefore.ino;
      } catch {
        parentMatches = false;
      }
    }
    let pathMatchesDescriptor = false;
    try {
      const pathMetadata = followSymbolicLinks ? statSync(path) : lstatSync(path);
      pathMatchesDescriptor = (followSymbolicLinks || !pathMetadata.isSymbolicLink())
        && fileBefore.dev === metadata.dev
        && fileBefore.ino === metadata.ino
        && pathMetadata.dev === metadata.dev
        && pathMetadata.ino === metadata.ino;
    } catch {
      pathMatchesDescriptor = false;
    }
    if (
      !metadata.isFile()
      || !parentMatches
      || !pathMatchesDescriptor
      || (requireSingleLink && metadata.nlink !== 1)
      || (
        requireCurrentUser
        && typeof process.getuid === "function"
        && metadata.uid !== process.getuid()
      )
    ) {
      throw unsafe();
    }
    if (
      options.forbiddenModeBits !== undefined
      && (metadata.mode & options.forbiddenModeBits) !== 0
    ) {
      throw unsafe({mode: `0o${(metadata.mode & 0o777).toString(8)}`});
    }
    if (metadata.size > options.maximumBytes) {
      throw new CommonsError(
        `${label} exceeds the ${String(options.maximumBytes)} byte limit: ${path}`,
        {
          code: options.tooLargeCode ?? "config_file_too_large",
          details: {
            path,
            maximum_bytes: options.maximumBytes,
            actual_bytes: metadata.size,
          },
        },
      );
    }
    const content = readBoundedTextFileDescriptor(descriptor, options.maximumBytes);
    if (content === null) {
      throw new CommonsError(
        `${label} exceeds the ${String(options.maximumBytes)} byte limit: ${path}`,
        {
          code: options.tooLargeCode ?? "config_file_too_large",
          details: {path, maximum_bytes: options.maximumBytes},
        },
      );
    }
    return content;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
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
