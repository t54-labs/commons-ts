import {createHash, randomUUID} from "node:crypto";
import {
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
  type Stats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {readBoundedTextFileDescriptor} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";

export type RuntimeInstallerOperation = "replace" | "remove" | "lock-reclaim" | "lock-release";

export type RuntimeInstallerFaultPoint =
  | "after-lock-acquired"
  | "after-manifest-write"
  | "before-temporary-write"
  | "after-temporary-write"
  | "before-commit-validation"
  | "after-quarantine"
  | "after-publish"
  | "before-lock-reclaim"
  | "before-lock-release";

export interface RuntimeInstallerFault {
  operation: RuntimeInstallerOperation;
  point: RuntimeInstallerFaultPoint;
  path: string;
}

export type RuntimeInstallerFaultInjector = (fault: RuntimeInstallerFault) => void;

export interface RuntimeOwnedFilePolicy {
  label: string;
  unsafe_code: string;
  unreadable_code: string;
  concurrent_code: string;
  recovery_code: string;
  unsupported_code: string;
  maximum_bytes?: number;
  unsafe_message?: (path: string) => string;
  unreadable_message?: (path: string) => string;
  concurrent_message?: (path: string) => string;
}

export interface RuntimeDirectorySnapshot {
  dev: number;
  ino: number;
  uid: number;
}

export type RuntimeFileSnapshot =
  | {state: "absent"; digest: "absent"}
  | {
      state: "present";
      digest: string;
      dev: number;
      ino: number;
      uid: number;
      mode: number;
      size: number;
      nlink: number;
    };

export interface RuntimeOwnedTextFile {
  content: string | null;
  snapshot: RuntimeFileSnapshot;
}

interface RuntimeFileTransactionManifest {
  version: 1;
  transaction_id: string;
  operation: "replace" | "remove";
  target_name: string;
  temporary_name: string | null;
  quarantine_name: string;
  expected: RuntimeFileSnapshot;
  next_digest: string | null;
  next_mode: number | null;
}

const transactionManifestName = ".commons-runtime-file-transaction.json";
const defaultMaximumBytes = 1_048_576;
const maximumManifestBytes = 64 * 1024;

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function currentUserId(): number | null {
  return typeof process.getuid === "function" ? process.getuid() : null;
}

function sameIdentity(
  left: Pick<Stats, "dev" | "ino">,
  right: Pick<Stats, "dev" | "ino">,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function sameSnapshotIdentity(
  left: Extract<RuntimeFileSnapshot, {state: "present"}>,
  right: Extract<RuntimeFileSnapshot, {state: "present"}>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function digest(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

function unsafe(path: string, policy: RuntimeOwnedFilePolicy, reason: string): never {
  throw new CommonsError(
    policy.unsafe_message?.(path) ?? `refusing to use unsafe ${policy.label}: ${path}`,
    {
      code: policy.unsafe_code,
      details: {path, reason},
      remediation:
        "Restore a single-link destination and user-owned, non-writable parent directories, then retry.",
    },
  );
}

function unreadable(
  path: string,
  policy: RuntimeOwnedFilePolicy,
  cause: unknown,
): never {
  throw new CommonsError(
    policy.unreadable_message?.(path) ?? `unable to inspect ${policy.label}: ${path}`,
    {
      code: policy.unreadable_code,
      details: {path},
      cause,
    },
  );
}

function concurrent(path: string, policy: RuntimeOwnedFilePolicy, reason: string): never {
  throw new CommonsError(
    policy.concurrent_message?.(path)
      ?? `${policy.label} changed while Commons was preparing an update`,
    {
      code: policy.concurrent_code,
      details: {path, reason},
      remediation: "Review the concurrent filesystem change and retry the Commons runtime command.",
    },
  );
}

function recoveryFailure(path: string, policy: RuntimeOwnedFilePolicy, reason: string): never {
  throw new CommonsError(`unable to recover an interrupted ${policy.label} transaction`, {
    code: policy.recovery_code,
    details: {path, reason},
    remediation:
      "Inspect the target and the private Commons transaction files before retrying installation.",
  });
}

function metadata(path: string, policy: RuntimeOwnedFilePolicy): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    return unreadable(path, policy, error);
  }
}

function assertOwnerAndMode(
  path: string,
  entry: Stats,
  policy: RuntimeOwnedFilePolicy,
  kind: "directory" | "file",
  privateFile = false,
): void {
  const uid = currentUserId();
  if (uid !== null && entry.uid !== uid) unsafe(path, policy, `${kind} is owned by another user`);
  const mode = entry.mode & 0o777;
  if (uid !== null && (mode & 0o022) !== 0) {
    unsafe(path, policy, `${kind} is group- or world-writable`);
  }
  if (uid !== null && privateFile && (mode & 0o077) !== 0) {
    unsafe(path, policy, "transaction state is not private");
  }
}

function descendantSegments(root: string, path: string, policy: RuntimeOwnedFilePolicy): string[] {
  const descendant = relative(resolve(root), resolve(path));
  if (descendant === ".." || descendant.startsWith(`..${sep}`) || isAbsolute(descendant)) {
    unsafe(path, policy, "path escapes the declared runtime root");
  }
  return descendant.split(sep).filter(Boolean);
}

export function ensureRuntimeOwnedDirectory(
  root: string,
  path: string,
  policy: RuntimeOwnedFilePolicy,
): RuntimeDirectorySnapshot {
  const canonicalRoot = resolve(root);
  const canonicalPath = resolve(path);
  descendantSegments(canonicalRoot, canonicalPath, policy);
  const existing = inspectRuntimeOwnedDirectory(canonicalRoot, canonicalPath, policy);
  if (existing !== null) return existing;
  mkdirSync(canonicalPath, {mode: 0o755, recursive: true});
  const created = inspectRuntimeOwnedDirectory(canonicalRoot, canonicalPath, policy);
  if (created === null) unsafe(canonicalPath, policy, "directory tree disappeared during creation");
  return created;
}

export function inspectRuntimeOwnedDirectory(
  root: string,
  path: string,
  policy: RuntimeOwnedFilePolicy,
): RuntimeDirectorySnapshot | null {
  const canonicalRoot = resolve(root);
  const canonicalPath = resolve(path);
  const segments = descendantSegments(canonicalRoot, canonicalPath, policy);
  let current = canonicalRoot;
  for (const [index, segment] of ["", ...segments].entries()) {
    if (index > 0) current = join(current, segment);
    const entry = metadata(current, policy);
    if (entry === null) return null;
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      unsafe(current, policy, "directory component is not a real directory");
    }
    assertOwnerAndMode(current, entry, policy, "directory");
  }
  const parent = metadata(canonicalPath, policy)!;
  return {dev: parent.dev, ino: parent.ino, uid: parent.uid};
}

export function assertRuntimeDirectoryUnchanged(
  path: string,
  expected: RuntimeDirectorySnapshot,
  policy: RuntimeOwnedFilePolicy,
): void {
  const current = metadata(path, policy);
  if (
    current === null
    || current.isSymbolicLink()
    || !current.isDirectory()
    || !sameIdentity(current, expected)
    || current.uid !== expected.uid
  ) {
    concurrent(path, policy, "parent directory identity changed");
  }
  assertOwnerAndMode(path, current, policy, "directory");
}

function readOwnedTextFile(
  path: string,
  policy: RuntimeOwnedFilePolicy,
  options: {allowLinkCountTwo?: boolean; privateFile?: boolean; maximumBytes?: number} = {},
): RuntimeOwnedTextFile {
  const before = metadata(path, policy);
  if (before === null) return {content: null, snapshot: {state: "absent", digest: "absent"}};
  const maximum = options.maximumBytes ?? policy.maximum_bytes ?? defaultMaximumBytes;
  if (before.isSymbolicLink() || !before.isFile() || before.size > maximum) {
    unsafe(path, policy, "destination is not a bounded regular file");
  }
  const allowedLinks = options.allowLinkCountTwo ? new Set([1, 2]) : new Set([1]);
  if (!allowedLinks.has(before.nlink)) unsafe(path, policy, "destination has unexpected hard links");
  assertOwnerAndMode(path, before, policy, "file", options.privateFile);

  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY
        | (constants.O_NONBLOCK ?? 0)
        | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || opened.size > maximum
      || !allowedLinks.has(opened.nlink)
      || !sameIdentity(before, opened)
    ) {
      concurrent(path, policy, "opened file identity does not match its path");
    }
    assertOwnerAndMode(path, opened, policy, "file", options.privateFile);
    const content = readBoundedTextFileDescriptor(descriptor, maximum);
    if (content === null) {
      concurrent(path, policy, "file exceeded its byte limit while it was being read");
    }
    const after = metadata(path, policy);
    if (
      after === null
      || !after.isFile()
      || !sameIdentity(opened, after)
      || after.size !== opened.size
      || after.nlink !== opened.nlink
      || (after.mode & 0o777) !== (opened.mode & 0o777)
      || after.uid !== opened.uid
    ) {
      concurrent(path, policy, "file identity changed while it was being read");
    }
    const mode = opened.mode & 0o777;
    return {
      content,
      snapshot: {
        state: "present",
        digest: digest(content),
        dev: opened.dev,
        ino: opened.ino,
        uid: opened.uid,
        mode,
        size: opened.size,
        nlink: opened.nlink,
      },
    };
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    if (nodeErrorCode(error) === "ELOOP") unsafe(path, policy, "destination became a symlink");
    return unreadable(path, policy, error);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function readRuntimeOwnedTextFile(
  path: string,
  policy: RuntimeOwnedFilePolicy,
): RuntimeOwnedTextFile {
  return readOwnedTextFile(path, policy);
}

export function runtimeFileSnapshotsEqual(
  left: RuntimeFileSnapshot,
  right: RuntimeFileSnapshot,
): boolean {
  if (left.state !== right.state || left.digest !== right.digest) return false;
  if (left.state === "absent" || right.state === "absent") return true;
  return left.dev === right.dev
    && left.ino === right.ino
    && left.uid === right.uid
    && left.mode === right.mode
    && left.size === right.size
    && left.nlink === right.nlink;
}

function writeExclusiveFile(path: string, content: string, mode: number): RuntimeFileSnapshot {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, content, "utf8");
    fchmodSync(descriptor, mode);
    fsyncSync(descriptor);
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.nlink !== 1) throw new Error("exclusive file lost ownership");
    return {
      state: "present",
      digest: digest(content),
      dev: opened.dev,
      ino: opened.ino,
      uid: opened.uid,
      mode: opened.mode & 0o777,
      size: opened.size,
      nlink: opened.nlink,
    };
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function validSnapshot(value: unknown): value is RuntimeFileSnapshot {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Record<string, unknown>;
  if (candidate["state"] === "absent") return candidate["digest"] === "absent";
  return candidate["state"] === "present"
    && typeof candidate["digest"] === "string"
    && /^[0-9a-f]{64}$/u.test(candidate["digest"])
    && ["dev", "ino", "uid", "mode", "size", "nlink"].every(
      (field) => Number.isSafeInteger(candidate[field]) && Number(candidate[field]) >= 0,
    )
    && Number(candidate["mode"]) <= 0o777
    && candidate["nlink"] === 1;
}

function safeTargetName(value: unknown): value is string {
  return typeof value === "string"
    && value.length > 0
    && value.length <= 255
    && value !== "."
    && value !== ".."
    && value !== transactionManifestName
    && value === basename(value)
    && !value.includes("\0");
}

function parseManifest(
  content: string,
  path: string,
  policy: RuntimeOwnedFilePolicy,
): RuntimeFileTransactionManifest {
  let value: unknown;
  try {
    value = JSON.parse(content) as unknown;
  } catch {
    return recoveryFailure(path, policy, "transaction manifest is invalid JSON");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return recoveryFailure(path, policy, "transaction manifest is not an object");
  }
  const candidate = value as Record<string, unknown>;
  const transactionId = candidate["transaction_id"];
  const targetName = candidate["target_name"];
  if (
    candidate["version"] !== 1
    || typeof transactionId !== "string"
    || !/^runtime_tx_[0-9a-f]{32}$/u.test(transactionId)
    || !["replace", "remove"].includes(String(candidate["operation"]))
    || !safeTargetName(targetName)
    || candidate["quarantine_name"] !== `.${targetName}.${transactionId}.previous`
    || !validSnapshot(candidate["expected"])
    || (
      candidate["operation"] === "replace"
      && (
        candidate["temporary_name"] !== `.${targetName}.${transactionId}.next`
        || typeof candidate["next_digest"] !== "string"
        || !/^[0-9a-f]{64}$/u.test(candidate["next_digest"])
        || !Number.isSafeInteger(candidate["next_mode"])
        || Number(candidate["next_mode"]) < 0
        || Number(candidate["next_mode"]) > 0o777
      )
    )
    || (
      candidate["operation"] === "remove"
      && (
        candidate["temporary_name"] !== null
        || candidate["next_digest"] !== null
        || candidate["next_mode"] !== null
      )
    )
  ) {
    return recoveryFailure(path, policy, "transaction manifest fields are invalid");
  }
  return candidate as unknown as RuntimeFileTransactionManifest;
}

function manifestPath(parent: string): string {
  return join(parent, transactionManifestName);
}

function restoreQuarantine(
  quarantine: string,
  target: string,
  policy: RuntimeOwnedFilePolicy,
): void {
  if (metadata(target, policy) !== null) return;
  try {
    linkSync(quarantine, target);
    unlinkSync(quarantine);
  } catch (error: unknown) {
    recoveryFailure(
      target,
      policy,
      `unable to restore quarantined destination: ${nodeErrorCode(error) ?? "unknown"}`,
    );
  }
}

function removeExactFile(
  path: string,
  expected: RuntimeFileSnapshot,
  parent: string,
  parentSnapshot: RuntimeDirectorySnapshot,
  policy: RuntimeOwnedFilePolicy,
): boolean {
  if (expected.state === "absent") return metadata(path, policy) === null;
  assertRuntimeDirectoryUnchanged(parent, parentSnapshot, policy);
  const quarantine = join(parent, `.${basename(path)}.cleanup.${randomUUID()}`);
  try {
    renameSync(path, quarantine);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return false;
    throw error;
  }
  try {
    const moved = readOwnedTextFile(quarantine, policy, {
      allowLinkCountTwo: expected.state === "present" && expected.nlink === 2,
    });
    if (!runtimeFileSnapshotsEqual(moved.snapshot, expected)) {
      restoreQuarantine(quarantine, path, policy);
      return false;
    }
    unlinkSync(quarantine);
    return true;
  } catch (error: unknown) {
    if (metadata(quarantine, policy) !== null) restoreQuarantine(quarantine, path, policy);
    throw error;
  }
}

function removeManifest(
  parent: string,
  parentSnapshot: RuntimeDirectorySnapshot,
  policy: RuntimeOwnedFilePolicy,
): void {
  const path = manifestPath(parent);
  const manifest = readOwnedTextFile(path, {...policy, maximum_bytes: maximumManifestBytes}, {
    privateFile: true,
    maximumBytes: maximumManifestBytes,
  });
  if (manifest.snapshot.state === "absent") return;
  if (!removeExactFile(path, manifest.snapshot, parent, parentSnapshot, policy)) {
    concurrent(path, policy, "transaction manifest changed during cleanup");
  }
}

function cleanupNextFile(
  path: string,
  expectedDigest: string,
  linkedDestination: RuntimeFileSnapshot | null,
  parent: string,
  parentSnapshot: RuntimeDirectorySnapshot,
  policy: RuntimeOwnedFilePolicy,
): void {
  const next = readOwnedTextFile(path, policy, {allowLinkCountTwo: true});
  if (next.snapshot.state === "absent") return;
  if (next.snapshot.digest !== expectedDigest) {
    recoveryFailure(path, policy, "temporary file digest does not match the manifest");
  }
  if (
    linkedDestination?.state === "present"
    && next.snapshot.state === "present"
    && !sameSnapshotIdentity(next.snapshot, linkedDestination)
  ) {
    recoveryFailure(path, policy, "temporary file is not linked to the published destination");
  }
  if (!removeExactFile(path, next.snapshot, parent, parentSnapshot, policy)) {
    recoveryFailure(path, policy, "temporary file changed during cleanup");
  }
}

export function recoverRuntimeFileTransaction(
  root: string,
  parent: string,
  policy: RuntimeOwnedFilePolicy,
): void {
  const parentSnapshot = ensureRuntimeOwnedDirectory(root, parent, policy);
  const path = manifestPath(parent);
  const manifestFile = readOwnedTextFile(path, {...policy, maximum_bytes: maximumManifestBytes}, {
    privateFile: true,
    maximumBytes: maximumManifestBytes,
  });
  if (manifestFile.content === null) return;
  const manifest = parseManifest(manifestFile.content, path, policy);
  const target = join(parent, manifest.target_name);
  const quarantine = join(parent, manifest.quarantine_name);
  const temporary = manifest.temporary_name === null ? null : join(parent, manifest.temporary_name);
  const current = readOwnedTextFile(target, policy, {allowLinkCountTwo: true});
  const previous = readOwnedTextFile(quarantine, policy);

  if (manifest.operation === "replace") {
    const nextDigest = manifest.next_digest!;
    if (current.snapshot.state === "present" && current.snapshot.digest === nextDigest) {
      if (temporary !== null) cleanupNextFile(
        temporary,
        nextDigest,
        current.snapshot,
        parent,
        parentSnapshot,
        policy,
      );
      if (previous.snapshot.state === "present") {
        if (!runtimeFileSnapshotsEqual(previous.snapshot, manifest.expected)) {
          recoveryFailure(quarantine, policy, "quarantine does not match the expected destination");
        }
        if (!removeExactFile(quarantine, previous.snapshot, parent, parentSnapshot, policy)) {
          recoveryFailure(quarantine, policy, "quarantine changed during committed recovery");
        }
      }
      removeManifest(parent, parentSnapshot, policy);
      return;
    }
    if (
      runtimeFileSnapshotsEqual(current.snapshot, manifest.expected)
      && previous.snapshot.state === "absent"
    ) {
      if (temporary !== null) cleanupNextFile(
        temporary,
        nextDigest,
        null,
        parent,
        parentSnapshot,
        policy,
      );
      removeManifest(parent, parentSnapshot, policy);
      return;
    }
    if (
      current.snapshot.state === "absent"
      && previous.snapshot.state === "present"
      && runtimeFileSnapshotsEqual(previous.snapshot, manifest.expected)
    ) {
      restoreQuarantine(quarantine, target, policy);
      if (temporary !== null) cleanupNextFile(
        temporary,
        nextDigest,
        null,
        parent,
        parentSnapshot,
        policy,
      );
      removeManifest(parent, parentSnapshot, policy);
      return;
    }
    if (
      manifest.expected.state === "absent"
      && current.snapshot.state === "absent"
      && previous.snapshot.state === "absent"
    ) {
      if (temporary !== null) cleanupNextFile(
        temporary,
        nextDigest,
        null,
        parent,
        parentSnapshot,
        policy,
      );
      removeManifest(parent, parentSnapshot, policy);
      return;
    }
    recoveryFailure(path, policy, "replace transaction state is ambiguous");
  }

  if (
    runtimeFileSnapshotsEqual(current.snapshot, manifest.expected)
    && previous.snapshot.state === "absent"
  ) {
    removeManifest(parent, parentSnapshot, policy);
    return;
  }
  if (
    current.snapshot.state === "absent"
    && previous.snapshot.state === "present"
    && runtimeFileSnapshotsEqual(previous.snapshot, manifest.expected)
  ) {
    if (!removeExactFile(quarantine, previous.snapshot, parent, parentSnapshot, policy)) {
      recoveryFailure(quarantine, policy, "quarantine changed during removal recovery");
    }
    removeManifest(parent, parentSnapshot, policy);
    return;
  }
  if (current.snapshot.state === "absent" && previous.snapshot.state === "absent") {
    removeManifest(parent, parentSnapshot, policy);
    return;
  }
  recoveryFailure(path, policy, "remove transaction state is ambiguous");
}

function createManifest(
  parent: string,
  manifest: RuntimeFileTransactionManifest,
  policy: RuntimeOwnedFilePolicy,
): void {
  const path = manifestPath(parent);
  try {
    writeExclusiveFile(path, `${JSON.stringify(manifest)}\n`, 0o600);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "EEXIST") {
      recoveryFailure(path, policy, "a stale transaction manifest was not recovered");
    }
    throw error;
  }
}

function publishTemporary(
  temporary: string,
  path: string,
  nextDigest: string,
  temporarySnapshot: RuntimeFileSnapshot,
  parent: string,
  parentSnapshot: RuntimeDirectorySnapshot,
  policy: RuntimeOwnedFilePolicy,
): void {
  try {
    linkSync(temporary, path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "EEXIST") {
      concurrent(path, policy, "destination reappeared before publish");
    }
    throw new CommonsError(`filesystem cannot publish ${policy.label} without replacement races`, {
      code: policy.unsupported_code,
      details: {path, cause: nodeErrorCode(error)},
      remediation: "Move the runtime configuration to a local filesystem with hard-link support.",
      cause: error,
    });
  }
  if (temporarySnapshot.state !== "present") {
    recoveryFailure(temporary, policy, "prepared file snapshot is absent");
  }
  const linkedTemporary: RuntimeFileSnapshot = {...temporarySnapshot, nlink: 2};
  if (!removeExactFile(temporary, linkedTemporary, parent, parentSnapshot, policy)) {
    recoveryFailure(temporary, policy, "prepared file changed after publication");
  }
  const installed = readOwnedTextFile(path, policy);
  if (installed.snapshot.state !== "present" || installed.snapshot.digest !== nextDigest) {
    recoveryFailure(path, policy, "published destination does not match prepared content");
  }
}

export function replaceRuntimeOwnedTextFile(options: {
  root: string;
  path: string;
  content: string;
  mode: number;
  expected: RuntimeFileSnapshot;
  policy: RuntimeOwnedFilePolicy;
  faultInjector?: RuntimeInstallerFaultInjector;
}): void {
  if (!Number.isSafeInteger(options.mode) || options.mode < 0 || options.mode > 0o777) {
    unsafe(options.path, options.policy, "requested file mode is invalid");
  }
  if (
    Buffer.byteLength(options.content, "utf8")
      > (options.policy.maximum_bytes ?? defaultMaximumBytes)
  ) {
    unsafe(options.path, options.policy, "replacement content exceeds its size limit");
  }
  const parent = dirname(options.path);
  const parentSnapshot = ensureRuntimeOwnedDirectory(options.root, parent, options.policy);
  recoverRuntimeFileTransaction(options.root, parent, options.policy);
  const transactionId = `runtime_tx_${randomUUID().replaceAll("-", "")}`;
  const temporaryName = `.${basename(options.path)}.${transactionId}.next`;
  const quarantineName = `.${basename(options.path)}.${transactionId}.previous`;
  const temporary = join(parent, temporaryName);
  const quarantine = join(parent, quarantineName);
  const nextDigest = digest(options.content);
  const manifest: RuntimeFileTransactionManifest = {
    version: 1,
    transaction_id: transactionId,
    operation: "replace",
    target_name: basename(options.path),
    temporary_name: temporaryName,
    quarantine_name: quarantineName,
    expected: options.expected,
    next_digest: nextDigest,
    next_mode: options.mode,
  };
  createManifest(parent, manifest, options.policy);
  options.faultInjector?.({
    operation: "replace",
    point: "after-manifest-write",
    path: options.path,
  });
  try {
    options.faultInjector?.({
      operation: "replace",
      point: "before-temporary-write",
      path: options.path,
    });
    const temporarySnapshot = writeExclusiveFile(temporary, options.content, options.mode);
    options.faultInjector?.({
      operation: "replace",
      point: "after-temporary-write",
      path: options.path,
    });
    options.faultInjector?.({
      operation: "replace",
      point: "before-commit-validation",
      path: options.path,
    });
    assertRuntimeDirectoryUnchanged(parent, parentSnapshot, options.policy);
    const current = readOwnedTextFile(options.path, options.policy);
    if (!runtimeFileSnapshotsEqual(current.snapshot, options.expected)) {
      concurrent(options.path, options.policy, "destination snapshot changed before commit");
    }
    if (options.expected.state === "present") {
      renameSync(options.path, quarantine);
      const moved = readOwnedTextFile(quarantine, options.policy);
      if (!runtimeFileSnapshotsEqual(moved.snapshot, options.expected)) {
        restoreQuarantine(quarantine, options.path, options.policy);
        concurrent(options.path, options.policy, "quarantined destination does not match the snapshot");
      }
    }
    options.faultInjector?.({
      operation: "replace",
      point: "after-quarantine",
      path: options.path,
    });
    assertRuntimeDirectoryUnchanged(parent, parentSnapshot, options.policy);
    publishTemporary(
      temporary,
      options.path,
      nextDigest,
      temporarySnapshot,
      parent,
      parentSnapshot,
      options.policy,
    );
    options.faultInjector?.({
      operation: "replace",
      point: "after-publish",
      path: options.path,
    });
    if (options.expected.state === "present") {
      const previous = readOwnedTextFile(quarantine, options.policy);
      if (!removeExactFile(quarantine, previous.snapshot, parent, parentSnapshot, options.policy)) {
        recoveryFailure(quarantine, options.policy, "previous destination changed during cleanup");
      }
    }
    removeManifest(parent, parentSnapshot, options.policy);
  } catch (error: unknown) {
    try {
      recoverRuntimeFileTransaction(options.root, parent, options.policy);
    } catch (recoveryError: unknown) {
      throw recoveryError;
    }
    throw error;
  }
}

export function removeRuntimeOwnedTextFile(options: {
  root: string;
  path: string;
  expected: RuntimeFileSnapshot;
  policy: RuntimeOwnedFilePolicy;
  faultInjector?: RuntimeInstallerFaultInjector;
}): boolean {
  if (options.expected.state === "absent") return false;
  const parent = dirname(options.path);
  const parentSnapshot = ensureRuntimeOwnedDirectory(options.root, parent, options.policy);
  recoverRuntimeFileTransaction(options.root, parent, options.policy);
  const transactionId = `runtime_tx_${randomUUID().replaceAll("-", "")}`;
  const quarantineName = `.${basename(options.path)}.${transactionId}.previous`;
  const quarantine = join(parent, quarantineName);
  const manifest: RuntimeFileTransactionManifest = {
    version: 1,
    transaction_id: transactionId,
    operation: "remove",
    target_name: basename(options.path),
    temporary_name: null,
    quarantine_name: quarantineName,
    expected: options.expected,
    next_digest: null,
    next_mode: null,
  };
  createManifest(parent, manifest, options.policy);
  options.faultInjector?.({
    operation: "remove",
    point: "after-manifest-write",
    path: options.path,
  });
  try {
    options.faultInjector?.({
      operation: "remove",
      point: "before-commit-validation",
      path: options.path,
    });
    assertRuntimeDirectoryUnchanged(parent, parentSnapshot, options.policy);
    const current = readOwnedTextFile(options.path, options.policy);
    if (!runtimeFileSnapshotsEqual(current.snapshot, options.expected)) {
      concurrent(options.path, options.policy, "destination snapshot changed before removal");
    }
    renameSync(options.path, quarantine);
    const moved = readOwnedTextFile(quarantine, options.policy);
    if (!runtimeFileSnapshotsEqual(moved.snapshot, options.expected)) {
      restoreQuarantine(quarantine, options.path, options.policy);
      concurrent(options.path, options.policy, "quarantined destination does not match the snapshot");
    }
    options.faultInjector?.({
      operation: "remove",
      point: "after-quarantine",
      path: options.path,
    });
    if (!removeExactFile(quarantine, moved.snapshot, parent, parentSnapshot, options.policy)) {
      recoveryFailure(quarantine, options.policy, "quarantine changed before deletion");
    }
    removeManifest(parent, parentSnapshot, options.policy);
    return true;
  } catch (error: unknown) {
    try {
      recoverRuntimeFileTransaction(options.root, parent, options.policy);
    } catch (recoveryError: unknown) {
      throw recoveryError;
    }
    throw error;
  }
}
