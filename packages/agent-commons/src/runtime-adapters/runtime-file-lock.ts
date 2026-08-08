import {randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {CommonsError} from "../contracts/index.js";
import {withFileLockAcquisitionMutex} from "../process/file-lock-mutex.js";
import {inspectProcess} from "../process/process-identity.js";

interface RuntimeFileLockMetadata {
  pid: number;
  lock_id: string | null;
  process_token: string | null;
  created_at: string;
}

export interface RuntimeProcessIdentity {
  alive: boolean | null;
  token: string | null;
  started_at_ms: number | null;
}

export interface RuntimeFileLockPolicy {
  label: string;
  busy_message?: string;
  busy_code: string;
  busy_details: Record<string, unknown>;
  busy_remediation: string;
  mutex_database?: string;
  inspect_process?: (pid: number) => RuntimeProcessIdentity;
}

const maximumLockBytes = 16 * 1024;
const malformedLockGraceMilliseconds = 30_000;

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function sameIdentity(left: Stats, right: Stats): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function pathMetadata(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw error;
  }
}

function defaultProcessIdentity(pid: number): RuntimeProcessIdentity {
  const inspected = inspectProcess(pid);
  return {
    alive: inspected.alive,
    token: inspected.token,
    started_at_ms: inspected.started_at_ms,
  };
}

function parseMetadata(content: string): RuntimeFileLockMetadata | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const candidate = parsed as Record<string, unknown>;
  if (
    !Number.isSafeInteger(candidate["pid"])
    || Number(candidate["pid"]) <= 0
    || typeof candidate["created_at"] !== "string"
    || (
      candidate["lock_id"] !== undefined
      && (typeof candidate["lock_id"] !== "string" || candidate["lock_id"].length < 8)
    )
    || (
      candidate["process_token"] !== undefined
      && candidate["process_token"] !== null
      && (
        typeof candidate["process_token"] !== "string"
        || !/^[0-9a-f]{64}$/u.test(candidate["process_token"])
      )
    )
  ) {
    return null;
  }
  return {
    pid: Number(candidate["pid"]),
    lock_id: typeof candidate["lock_id"] === "string" ? candidate["lock_id"] : null,
    process_token:
      typeof candidate["process_token"] === "string" ? candidate["process_token"] : null,
    created_at: candidate["created_at"],
  };
}

function pathStillMatches(
  path: string,
  opened: Stats,
  expectedContent: string,
): boolean {
  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch {
      return false;
    }
    const current = fstatSync(descriptor);
    return current.isFile()
      && current.size <= maximumLockBytes
      && sameIdentity(opened, current)
      && readFileSync(descriptor, "utf8") === expectedContent;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function ownerIsStale(
  metadata: RuntimeFileLockMetadata,
  inspectProcess: (pid: number) => RuntimeProcessIdentity,
): boolean {
  const identity = inspectProcess(metadata.pid);
  if (identity.alive === false) return true;
  if (identity.alive !== true) return false;
  if (metadata.process_token !== null && identity.token !== null) {
    return metadata.process_token !== identity.token;
  }
  const createdAt = Date.parse(metadata.created_at);
  return identity.started_at_ms !== null
    && Number.isFinite(createdAt)
    && identity.started_at_ms > createdAt;
}

function reclaimStaleLock(
  path: string,
  inspectProcess: (pid: number) => RuntimeProcessIdentity,
): boolean {
  let descriptor: number | null = null;
  try {
    try {
      descriptor = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    } catch (error: unknown) {
      return nodeErrorCode(error) === "ENOENT";
    }
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.size > maximumLockBytes) return false;
    const content = readFileSync(descriptor, "utf8");
    const metadata = parseMetadata(content);
    if (metadata !== null) {
      if (!ownerIsStale(metadata, inspectProcess)) return false;
    } else if (Date.now() - opened.mtimeMs < malformedLockGraceMilliseconds) {
      return false;
    }
    const current = pathMetadata(path);
    if (current === null) return true;
    if (!pathStillMatches(path, opened, content)) return false;
    unlinkSync(path);
    return true;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function busyError(policy: RuntimeFileLockPolicy): CommonsError {
  return new CommonsError(
    policy.busy_message ?? `${policy.label} is being changed by another process`,
    {
      code: policy.busy_code,
      details: policy.busy_details,
      remediation: policy.busy_remediation,
    },
  );
}

export function withRuntimeFileLock<T>(
  path: string,
  policy: RuntimeFileLockPolicy,
  action: () => T,
): T {
  const inspectProcess = policy.inspect_process ?? defaultProcessIdentity;
  const ownerIdentity = inspectProcess(process.pid);
  const descriptor = withFileLockAcquisitionMutex(
    policy.mutex_database ?? `${path}.mutex.db`,
    () => {
      let acquired: number | null = null;
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          acquired = openSync(
            path,
            constants.O_CREAT
              | constants.O_EXCL
              | constants.O_RDWR
              | (constants.O_NOFOLLOW ?? 0),
            0o600,
          );
          break;
        } catch (error: unknown) {
          if (nodeErrorCode(error) !== "EEXIST") throw error;
          if (
            attempt === 0
            && reclaimStaleLock(path, inspectProcess)
          ) {
            continue;
          }
          throw busyError(policy);
        }
      }
      if (acquired === null) throw busyError(policy);
      return acquired;
    },
  );

  const metadata: RuntimeFileLockMetadata = {
    pid: process.pid,
    lock_id: `runtime_lock_${randomUUID().replaceAll("-", "")}`,
    process_token: ownerIdentity.token,
    created_at: new Date().toISOString(),
  };
  try {
    writeFileSync(descriptor, `${JSON.stringify(metadata)}\n`, "utf8");
    fsyncSync(descriptor);
    return action();
  } finally {
    try {
      const owned = fstatSync(descriptor);
      const current = pathMetadata(path);
      if (
        current?.isFile()
        && pathStillMatches(path, owned, `${JSON.stringify(metadata)}\n`)
      ) {
        unlinkSync(path);
      }
    } finally {
      closeSync(descriptor);
    }
  }
}
