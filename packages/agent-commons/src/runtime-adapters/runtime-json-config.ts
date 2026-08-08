import {createHash, randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {CommonsError} from "../contracts/index.js";

export type RuntimeJsonObject = Record<string, unknown>;

export interface RuntimeJsonSnapshot {
  digest: string;
  value: RuntimeJsonObject;
}

export interface RuntimeJsonConfigPolicy {
  label: string;
  unsafe_code: string;
  unreadable_code: string;
  invalid_code: string;
  busy_code: string;
  concurrent_code: string;
  maximum_bytes?: number;
  new_file_mode?: number;
  unsafe_message?: (path: string) => string;
  unreadable_message?: (path: string) => string;
  invalid_json_message?: (path: string) => string;
  non_object_message?: (path: string) => string;
}

const absentDigest = "absent";
const defaultMaximumBytes = 1_048_576;

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function metadata(path: string, policy: RuntimeJsonConfigPolicy): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw new CommonsError(
      policy.unreadable_message?.(path) ?? `unable to inspect ${policy.label}: ${path}`,
      {
      code: policy.unreadable_code,
      details: {path},
      cause: error,
      },
    );
  }
}

function unsafe(path: string, policy: RuntimeJsonConfigPolicy): never {
  throw new CommonsError(
    policy.unsafe_message?.(path) ?? `refusing to use unsafe ${policy.label}: ${path}`,
    {
    code: policy.unsafe_code,
    details: {path},
    remediation:
      "Replace destination symlinks and non-directory components, then retry installation.",
    },
  );
}

function descendantSegments(root: string, path: string, policy: RuntimeJsonConfigPolicy): string[] {
  const descendant = relative(resolve(root), resolve(path));
  if (
    descendant === ".."
    || descendant.startsWith(`..${sep}`)
    || isAbsolute(descendant)
  ) {
    unsafe(path, policy);
  }
  return descendant.split(sep).filter(Boolean);
}

function assertRoot(root: string, policy: RuntimeJsonConfigPolicy): void {
  const entry = metadata(root, policy);
  if (entry === null || entry.isDirectory()) return;
  if (entry.isSymbolicLink()) {
    try {
      if (statSync(root).isDirectory()) return;
    } catch {
      unsafe(root, policy);
    }
  }
  unsafe(root, policy);
}

function assertDirectoryTree(root: string, path: string, policy: RuntimeJsonConfigPolicy): void {
  assertRoot(root, policy);
  let current = resolve(root);
  for (const segment of descendantSegments(root, path, policy)) {
    current = join(current, segment);
    const entry = metadata(current, policy);
    if (entry === null) return;
    if (entry.isSymbolicLink() || !entry.isDirectory()) unsafe(current, policy);
  }
}

function digest(content: string | null): string {
  return content === null
    ? absentDigest
    : createHash("sha256").update(content).digest("hex");
}

function readContent(path: string, policy: RuntimeJsonConfigPolicy): string | null {
  const entry = metadata(path, policy);
  if (entry === null) return null;
  const maximum = policy.maximum_bytes ?? defaultMaximumBytes;
  if (!entry.isFile() || entry.size > maximum) unsafe(path, policy);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > maximum) unsafe(path, policy);
    return readFileSync(descriptor, "utf8");
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ELOOP") unsafe(path, policy);
    throw error;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function parseObject(
  content: string | null,
  path: string,
  policy: RuntimeJsonConfigPolicy,
): RuntimeJsonObject {
  if (content === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error: unknown) {
    throw new CommonsError(
      policy.invalid_json_message?.(path) ?? `invalid JSON in ${policy.label}: ${path}`,
      {
      code: policy.invalid_code,
      details: {path},
      remediation: `Repair the existing ${basename(path)} file before installing Commons hooks.`,
      cause: error,
      },
    );
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CommonsError(
      policy.non_object_message?.(path) ?? `${policy.label} must contain a JSON object: ${path}`,
      {
      code: policy.invalid_code,
      details: {path},
      },
    );
  }
  return parsed as RuntimeJsonObject;
}

export function readRuntimeJsonConfig(
  path: string,
  policy: RuntimeJsonConfigPolicy,
): RuntimeJsonSnapshot {
  const content = readContent(path, policy);
  return {digest: digest(content), value: parseObject(content, path, policy)};
}

export function withRuntimeJsonMutation<T>(
  root: string,
  path: string,
  policy: RuntimeJsonConfigPolicy,
  action: () => T,
): T {
  const parent = dirname(path);
  assertDirectoryTree(root, parent, policy);
  mkdirSync(parent, {mode: 0o755, recursive: true});
  assertDirectoryTree(root, parent, policy);
  const lockPath = `${path}.commons.lock`;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      lockPath,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(
      descriptor,
      `${JSON.stringify({pid: process.pid, created_at: new Date().toISOString()})}\n`,
    );
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
  } catch (error: unknown) {
    if (descriptor !== null) closeSync(descriptor);
    if (nodeErrorCode(error) === "EEXIST") {
      throw new CommonsError(`${policy.label} is being changed by another process`, {
        code: policy.busy_code,
        details: {path},
        remediation: "Wait for the other hook update to finish, then retry.",
      });
    }
    throw error;
  }
  try {
    return action();
  } finally {
    const lock = metadata(lockPath, policy);
    if (lock?.isFile()) rmSync(lockPath, {force: true});
  }
}

export function writeRuntimeJsonConfig(
  root: string,
  path: string,
  payload: RuntimeJsonObject,
  expectedDigest: string,
  policy: RuntimeJsonConfigPolicy,
): void {
  const parent = dirname(path);
  assertDirectoryTree(root, parent, policy);
  mkdirSync(parent, {mode: 0o755, recursive: true});
  assertDirectoryTree(root, parent, policy);
  const current = metadata(path, policy);
  if (current !== null && !current.isFile()) unsafe(path, policy);
  const mode = current === null ? policy.new_file_mode ?? 0o644 : current.mode & 0o777;
  const temporary = join(parent, `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    fchmodSync(descriptor, mode);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    assertDirectoryTree(root, parent, policy);
    const destination = metadata(path, policy);
    if (destination !== null && !destination.isFile()) unsafe(path, policy);
    if (digest(readContent(path, policy)) !== expectedDigest) {
      throw new CommonsError(`${policy.label} changed while Commons was preparing an update`, {
        code: policy.concurrent_code,
        details: {path},
        remediation: "Review the concurrent change and retry the Commons hook command.",
      });
    }
    renameSync(temporary, path);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporary, {force: true});
  }
}
