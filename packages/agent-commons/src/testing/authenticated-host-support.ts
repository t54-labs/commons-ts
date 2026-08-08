import {spawn, type ChildProcess} from "node:child_process";
import {createHash} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type {Stats} from "node:fs";
import {dirname, isAbsolute} from "node:path";

const defaultCredentialLimit = 1_048_576;
const defaultOutputLimit = 2 * 1_048_576;

export interface PrivateCredentialCopy {
  bytes: number;
  destination: string;
  device: number;
  inode: number;
}

export interface BoundedHostProcessOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  timeoutMilliseconds: number;
  terminationGraceMilliseconds?: number;
  maximumOutputBytes?: number;
  processGroupId?: number;
  signal?: AbortSignal;
}

export interface BoundedHostProcessResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

function privateDirectory(path: string): void {
  mkdirSync(path, {mode: 0o700, recursive: true});
  const metadata = lstatSync(path);
  if (!metadata.isDirectory() || metadata.isSymbolicLink()) {
    throw new Error("authenticated host destination parent must be a real directory");
  }
  chmodSync(path, 0o700);
}

function assertPrivateRegularFile(path: string, metadata: Stats): void {
  if (!metadata.isFile()) throw new Error("authenticated host credential must be a regular file");
  if (metadata.nlink !== 1) {
    throw new Error("authenticated host credential must not have additional hard links");
  }
  if ((metadata.mode & 0o077) !== 0) {
    throw new Error("authenticated host credential must not be accessible by group or other users");
  }
  if (typeof process.getuid === "function" && metadata.uid !== process.getuid()) {
    throw new Error("authenticated host credential must be owned by the current user");
  }
  if (metadata.size <= 0 || metadata.size > defaultCredentialLimit) {
    throw new Error("authenticated host credential size is outside the supported private-file limit");
  }
  if (!isAbsolute(path)) throw new Error("authenticated host credential path must be absolute");
}

function withPrivateCredential<T>(
  source: string,
  callback: (credential: Buffer, metadata: Stats) => T,
): T {
  if (!isAbsolute(source)) throw new Error("authenticated host credential path must be absolute");
  let descriptor: number | null = null;
  let credential: Buffer | null = null;
  try {
    descriptor = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(descriptor);
    assertPrivateRegularFile(source, before);
    credential = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (
      before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
    ) {
      throw new Error("authenticated host credential changed while it was being read");
    }
    return callback(credential, before);
  } finally {
    credential?.fill(0);
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function copyPrivateCredential(source: string, destination: string): PrivateCredentialCopy {
  if (!isAbsolute(source) || !isAbsolute(destination)) {
    throw new Error("authenticated host credential paths must be absolute");
  }
  privateDirectory(dirname(destination));
  let destinationDescriptor: number | null = null;
  let completed = false;
  try {
    return withPrivateCredential(source, (credential) => {
      destinationDescriptor = openSync(
        destination,
        constants.O_CREAT
          | constants.O_EXCL
          | constants.O_WRONLY
          | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      let offset = 0;
      while (offset < credential.length) {
        offset += writeSync(destinationDescriptor, credential, offset);
      }
      fchmodSync(destinationDescriptor, 0o600);
      fsyncSync(destinationDescriptor);
      const copied = fstatSync(destinationDescriptor);
      if (!copied.isFile() || copied.nlink !== 1 || (copied.mode & 0o777) !== 0o600) {
        throw new Error("authenticated host credential copy did not retain private file semantics");
      }
      completed = true;
      return {
        bytes: credential.length,
        destination,
        device: copied.dev,
        inode: copied.ino,
      };
    });
  } finally {
    if (destinationDescriptor !== null) closeSync(destinationDescriptor);
    if (!completed) {
      try {
        unlinkSync(destination);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

export function removePrivateCredentialCopy(copy: PrivateCredentialCopy): void {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(copy.destination, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(descriptor);
    if (
      !before.isFile()
      || before.dev !== copy.device
      || before.ino !== copy.inode
      || before.nlink !== 1
      || (before.mode & 0o777) !== 0o600
    ) {
      throw new Error("authenticated host credential copy identity changed before cleanup");
    }
    unlinkSync(copy.destination);
    const after = fstatSync(descriptor);
    if (after.nlink !== 0) {
      throw new Error("authenticated host credential copy retained a filesystem link after cleanup");
    }
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function assertTreeOmitsPrivateCredential(source: string, root: string): void {
  withPrivateCredential(source, (credential) => {
    const visit = (directory: string): void => {
      for (const entry of readdirSync(directory, {withFileTypes: true})) {
        const path = `${directory}/${entry.name}`;
        if (entry.isDirectory()) {
          visit(path);
          continue;
        }
        if (!entry.isFile()) continue;
        const metadata = lstatSync(path);
        if (metadata.size < credential.length) continue;
        const value = readFileSync(path);
        if (value.includes(credential)) {
          throw new Error("exact npm package contains the selected authenticated host credential");
        }
      }
    };
    visit(root);
  });
}

export function validatePrivateCredential(source: string): void {
  withPrivateCredential(source, () => undefined);
}

export interface PrivateExecutableCopy {
  bytes: number;
  destination: string;
  sha256: string;
}

export function copyPrivateExecutable(source: string, destination: string): PrivateExecutableCopy {
  if (!isAbsolute(source) || !isAbsolute(destination)) {
    throw new Error("authenticated host executable paths must be absolute");
  }
  privateDirectory(dirname(destination));
  let sourceDescriptor: number | null = null;
  let destinationDescriptor: number | null = null;
  let copyBuffer: Buffer | null = null;
  let completed = false;
  try {
    sourceDescriptor = openSync(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const before = fstatSync(sourceDescriptor);
    if (!before.isFile() || before.nlink !== 1 || (before.mode & 0o111) === 0) {
      throw new Error("authenticated host executable must be a single executable regular file");
    }
    if ((before.mode & 0o022) !== 0) {
      throw new Error("authenticated host executable must not be group- or world-writable");
    }
    if (
      typeof process.getuid === "function"
      && before.uid !== process.getuid()
      && before.uid !== 0
    ) {
      throw new Error("authenticated host executable must be owned by the current user or root");
    }
    destinationDescriptor = openSync(
      destination,
      constants.O_CREAT
        | constants.O_EXCL
        | constants.O_WRONLY
        | (constants.O_NOFOLLOW ?? 0),
      0o500,
    );
    const hash = createHash("sha256");
    copyBuffer = Buffer.allocUnsafe(1_048_576);
    let offset = 0;
    while (offset < before.size) {
      const bytes = readSync(sourceDescriptor, copyBuffer, 0, copyBuffer.length, offset);
      if (bytes === 0) break;
      hash.update(copyBuffer.subarray(0, bytes));
      let written = 0;
      while (written < bytes) {
        written += writeSync(destinationDescriptor, copyBuffer, written, bytes - written);
      }
      offset += bytes;
    }
    const after = fstatSync(sourceDescriptor);
    if (
      offset !== before.size
      || before.dev !== after.dev
      || before.ino !== after.ino
      || before.size !== after.size
      || before.mtimeMs !== after.mtimeMs
    ) {
      throw new Error("authenticated host executable changed while it was being copied");
    }
    fchmodSync(destinationDescriptor, 0o500);
    fsyncSync(destinationDescriptor);
    const copied = fstatSync(destinationDescriptor);
    if (!copied.isFile() || copied.nlink !== 1 || (copied.mode & 0o777) !== 0o500) {
      throw new Error("authenticated host executable copy is not private and immutable");
    }
    completed = true;
    return {bytes: before.size, destination, sha256: hash.digest("hex")};
  } finally {
    copyBuffer?.fill(0);
    if (destinationDescriptor !== null) closeSync(destinationDescriptor);
    if (sourceDescriptor !== null) closeSync(sourceDescriptor);
    if (!completed) {
      try {
        unlinkSync(destination);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
    }
  }
}

const inheritedHostEnvironment = new Set([
  "ALL_PROXY",
  "COLORTERM",
  "FORCE_COLOR",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "LANG",
  "LC_ALL",
  "LC_CTYPE",
  "NO_COLOR",
  "NO_PROXY",
  "SHELL",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "TERM",
  "TZ",
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);

export function isolatedHostEnvironment(
  source: NodeJS.ProcessEnv,
  overrides: Readonly<Record<string, string>>,
): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    Object.entries(source).filter(([key]) => inheritedHostEnvironment.has(key) || key.startsWith("LC_")),
  );
  return {...inherited, ...overrides};
}

function appendBounded(
  retained: Buffer[],
  chunk: Buffer | string,
  state: {bytes: number; overflowed: boolean},
  maximum: number,
): void {
  const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
  const remaining = maximum - state.bytes;
  if (remaining > 0) retained.push(value.subarray(0, remaining));
  state.bytes += value.length;
  if (state.bytes > maximum) state.overflowed = true;
}

function signalChild(
  child: ChildProcess,
  signal: NodeJS.Signals,
  processGroupId: number | undefined,
): void {
  try {
    if (processGroupId !== undefined && process.platform !== "win32") {
      process.kill(-processGroupId, signal);
    } else {
      child.kill(signal);
    }
  } catch {
    // The child exited between the status check and signal delivery.
  }
}

async function delay(milliseconds: number): Promise<void> {
  await new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

export function processGroupExists(processGroupId: number): boolean {
  if (process.platform === "win32") return false;
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return false;
    throw error;
  }
}

export async function drainProcessGroup(processGroupId: number): Promise<void> {
  if (process.platform === "win32" || !processGroupExists(processGroupId)) return;
  try {
    process.kill(-processGroupId, "SIGTERM");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
  const gracefulDeadline = Date.now() + 2_000;
  while (Date.now() < gracefulDeadline && processGroupExists(processGroupId)) {
    await delay(25);
  }
  if (processGroupExists(processGroupId)) {
    try {
      process.kill(-processGroupId, "SIGKILL");
    } catch (error: unknown) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
  const killDeadline = Date.now() + 5_000;
  while (Date.now() < killDeadline && processGroupExists(processGroupId)) {
    await delay(25);
  }
  if (processGroupExists(processGroupId)) {
    throw new Error("authenticated host process group remained alive");
  }
}

export async function runBoundedHostProcess(
  executable: string,
  argv: readonly string[],
  options: BoundedHostProcessOptions,
): Promise<BoundedHostProcessResult> {
  const maximumOutputBytes = options.maximumOutputBytes ?? defaultOutputLimit;
  const terminationGraceMilliseconds = options.terminationGraceMilliseconds ?? 5_000;
  if (!Number.isSafeInteger(options.timeoutMilliseconds) || options.timeoutMilliseconds < 1_000) {
    throw new Error("authenticated host timeout must be at least 1000ms");
  }
  if (!Number.isSafeInteger(maximumOutputBytes) || maximumOutputBytes < 1_024) {
    throw new Error("authenticated host output limit must be at least 1024 bytes");
  }
  if (
    options.processGroupId !== undefined
    && (!Number.isSafeInteger(options.processGroupId) || options.processGroupId <= 1)
  ) {
    throw new Error("authenticated host process group id must be a positive process identifier");
  }
  const child = spawn(executable, [...argv], {
    cwd: options.cwd,
    env: options.environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const stdoutState = {bytes: 0, overflowed: false};
  const stderrState = {bytes: 0, overflowed: false};
  let terminationReason: "aborted" | "output_limit" | "timeout" | null = null;
  let requestTermination: ((reason: "aborted" | "output_limit" | "timeout") => void) | null = null;
  child.stdout?.on("data", (chunk: Buffer | string) => {
    appendBounded(stdout, chunk, stdoutState, maximumOutputBytes);
    if (stdoutState.overflowed) requestTermination?.("output_limit");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    appendBounded(stderr, chunk, stderrState, maximumOutputBytes);
    if (stderrState.overflowed) requestTermination?.("output_limit");
  });
  const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
    (resolvePromise, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolvePromise({code, signal}));
    },
  );
  let resolveTermination: (() => void) | null = null;
  const termination = new Promise<void>((resolvePromise) => {
    resolveTermination = resolvePromise;
  });
  requestTermination = (reason) => {
    if (terminationReason !== null) return;
    terminationReason = reason;
    signalChild(child, "SIGTERM", options.processGroupId);
    resolveTermination?.();
  };
  const timeout = setTimeout(() => requestTermination?.("timeout"), options.timeoutMilliseconds);
  const onAbort = (): void => requestTermination?.("aborted");
  options.signal?.addEventListener("abort", onAbort, {once: true});
  if (options.signal?.aborted) onAbort();
  let result: {code: number | null; signal: NodeJS.Signals | null} | null = null;
  try {
    const first = await Promise.race([
      exit.then((value) => ({kind: "exit" as const, value})),
      termination.then(() => ({kind: "termination" as const})),
    ]);
    if (first.kind === "exit") {
      result = first.value;
    } else {
      result = await Promise.race([
        exit,
        delay(terminationGraceMilliseconds).then(() => null),
      ]);
      if (result === null) {
        signalChild(child, "SIGKILL", options.processGroupId);
        result = await Promise.race([
          exit,
          delay(terminationGraceMilliseconds).then(() => null),
        ]);
      }
    }
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", onAbort);
  }
  if (terminationReason !== null) {
    if (result === null) throw new Error("authenticated host process did not terminate after SIGKILL");
    throw new Error(`authenticated host process terminated: ${terminationReason}`);
  }
  if (result === null) throw new Error("authenticated host process exited without a status");
  return {
    ...result,
    stdout: Buffer.concat(stdout).toString("utf8"),
    stderr: Buffer.concat(stderr).toString("utf8"),
  };
}
