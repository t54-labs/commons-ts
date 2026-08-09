import {basename, dirname, join} from "node:path";
import {CommonsError} from "../contracts/index.js";
import {withRuntimeFileLock} from "./runtime-file-lock.js";
import {
  ensureRuntimeOwnedDirectory,
  inspectRuntimeOwnedDirectory,
  readRuntimeOwnedTextFile,
  recoverRuntimeFileTransaction,
  replaceRuntimeOwnedTextFile,
  type RuntimeFileSnapshot,
  type RuntimeInstallerFaultInjector,
  type RuntimeOwnedFilePolicy,
} from "./runtime-owned-file.js";

export type RuntimeJsonObject = Record<string, unknown>;

export interface RuntimeJsonSnapshot {
  digest: string;
  value: RuntimeJsonObject;
  file: RuntimeFileSnapshot;
}

export interface RuntimeJsonConfigPolicy {
  label: string;
  unsafe_code: string;
  unreadable_code: string;
  invalid_code: string;
  busy_code: string;
  concurrent_code: string;
  recovery_code?: string;
  unsupported_code?: string;
  maximum_bytes?: number;
  new_file_mode?: number;
  unsafe_message?: (path: string) => string;
  unreadable_message?: (path: string) => string;
  invalid_json_message?: (path: string) => string;
  non_object_message?: (path: string) => string;
}

function ownedFilePolicy(policy: RuntimeJsonConfigPolicy): RuntimeOwnedFilePolicy {
  return {
    label: policy.label,
    unsafe_code: policy.unsafe_code,
    unreadable_code: policy.unreadable_code,
    concurrent_code: policy.concurrent_code,
    recovery_code: policy.recovery_code ?? `${policy.concurrent_code}_recovery`,
    unsupported_code: policy.unsupported_code ?? `${policy.concurrent_code}_unsupported_filesystem`,
    ...(policy.maximum_bytes === undefined ? {} : {maximum_bytes: policy.maximum_bytes}),
    ...(policy.unsafe_message === undefined ? {} : {unsafe_message: policy.unsafe_message}),
    ...(policy.unreadable_message === undefined ? {} : {unreadable_message: policy.unreadable_message}),
  };
}

function parseObject(
  content: string | null,
  path: string,
  policy: RuntimeJsonConfigPolicy,
): RuntimeJsonObject {
  if (content === null) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(content) as unknown;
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
  root?: string,
): RuntimeJsonSnapshot {
  const filePolicy = ownedFilePolicy(policy);
  if (root !== undefined && inspectRuntimeOwnedDirectory(root, dirname(path), filePolicy) === null) {
    return {digest: "absent", value: {}, file: {state: "absent", digest: "absent"}};
  }
  const file = readRuntimeOwnedTextFile(path, filePolicy);
  return {
    digest: file.snapshot.digest,
    value: parseObject(file.content, path, policy),
    file: file.snapshot,
  };
}

export function withRuntimeJsonMutation<T>(
  root: string,
  path: string,
  policy: RuntimeJsonConfigPolicy,
  action: () => T,
  faultInjector?: RuntimeInstallerFaultInjector,
): T {
  const parent = dirname(path);
  const filePolicy = ownedFilePolicy(policy);
  ensureRuntimeOwnedDirectory(root, parent, filePolicy);
  const lockPath = `${path}.commons.lock`;
  return withRuntimeFileLock(lockPath, {
    label: policy.label,
    busy_code: policy.busy_code,
    busy_details: {path},
    busy_remediation: "Wait for the other hook update to finish, then retry.",
    mutex_database: join(parent, ".commons-file-lock-mutex.db"),
    ...(faultInjector === undefined ? {} : {fault_injector: faultInjector}),
  }, () => {
    recoverRuntimeFileTransaction(root, parent, filePolicy);
    faultInjector?.({operation: "replace", point: "after-lock-acquired", path});
    return action();
  });
}

export function writeRuntimeJsonConfig(
  root: string,
  path: string,
  payload: RuntimeJsonObject,
  expected: RuntimeJsonSnapshot,
  policy: RuntimeJsonConfigPolicy,
  faultInjector?: RuntimeInstallerFaultInjector,
): void {
  const mode = expected.file.state === "present"
    ? expected.file.mode
    : policy.new_file_mode ?? 0o644;
  replaceRuntimeOwnedTextFile({
    root,
    path,
    content: `${JSON.stringify(payload, null, 2)}\n`,
    mode,
    expected: expected.file,
    policy: ownedFilePolicy(policy),
    ...(faultInjector === undefined ? {} : {faultInjector}),
  });
}
