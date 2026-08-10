import {spawn, type ChildProcess} from "node:child_process";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readlinkSync,
  realpathSync,
  rmSync,
} from "node:fs";
import {dirname, isAbsolute, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {ensurePrivateDirectory} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import {inspectProcess} from "../process/process-identity.js";
import {readDaemonControlToken, removeOwnedDaemonControlToken} from "./control-token.js";
import {
  daemonMarkerMatchesPackage,
  daemonMarkerMatchesProcess,
  daemonProcessMarkerPath,
  readDaemonProcessMarker,
  removeOwnedDaemonProcessMarker,
  type DaemonProcessMarker,
} from "./process-marker.js";

export interface DaemonStatus {
  pid: number | null;
  pid_file: string;
  pid_alive: boolean;
  http_healthy: boolean;
  url: string;
}

export interface DaemonControlOptions {
  paths: CommonsPaths;
  environment?: CommonsEnvironment;
}

interface HealthResult {
  healthy: boolean;
  pid: number | null;
}

interface AuthenticatedDaemonIdentity {
  authenticated: boolean;
  pid: number | null;
  package_version: string | null;
}

type DaemonRuntime = "python" | "typescript";

interface DaemonPidFileIdentity {
  dev: number;
  ino: number;
  mtime_ms: number;
  pid: number;
  size: number;
}

interface DaemonProcessOwnership {
  marker: DaemonProcessMarker | null;
  pid: number;
  pid_file: DaemonPidFileIdentity;
  process_token: string;
  runtime: DaemonRuntime;
  source: "legacy" | "marker";
}

type ProcessTokenState = "different" | "same" | "unknown";

const maximumPidFileBytes = 64;
export const MAX_DAEMON_LOG_BYTES = 1_048_576;
export const MAX_DAEMON_LOG_LINES = 10_000;

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function daemonEntrypoint(): string {
  return fileURLToPath(new URL("../cli/commonsd.js", import.meta.url));
}

function daemonPackageVersion(): string {
  const path = fileURLToPath(new URL("../../package.json", import.meta.url));
  const payload = JSON.parse(readFileSync(path, "utf8")) as {version?: unknown};
  if (typeof payload.version !== "string" || payload.version.length === 0) {
    throw new CommonsError(`package metadata has no version: ${path}`);
  }
  return payload.version;
}

export function daemonPort(environment: CommonsEnvironment = process.env): number {
  const raw = environment["COMMONS_DAEMON_PORT"] ?? "8765";
  if (!/^\d+$/u.test(raw)) {
    throw new CommonsError(`invalid Commons daemon port: ${raw}`, {code: "invalid_daemon_port"});
  }
  const port = Number(raw);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65_535) {
    throw new CommonsError(`invalid Commons daemon port: ${raw}`, {code: "invalid_daemon_port"});
  }
  return port;
}

export function daemonUrl(
  environment: CommonsEnvironment = process.env,
  path = "/health",
): string {
  return `http://127.0.0.1:${String(daemonPort(environment))}${path}`;
}

function samePidFileIdentity(
  left: DaemonPidFileIdentity,
  right: DaemonPidFileIdentity,
): boolean {
  return left.dev === right.dev
    && left.ino === right.ino
    && left.mtime_ms === right.mtime_ms
    && left.pid === right.pid
    && left.size === right.size;
}

function readDaemonPidFileIdentity(path: string): DaemonPidFileIdentity | null {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY
        | (constants.O_NONBLOCK ?? 0)
        | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    return null;
  }
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size > maximumPidFileBytes) {
      return null;
    }
    const raw = readFileSync(descriptor, "utf8").trim();
    if (!/^\d+$/u.test(raw)) return null;
    const pid = Number(raw);
    if (!Number.isSafeInteger(pid) || pid <= 1) return null;
    return {
      dev: metadata.dev,
      ino: metadata.ino,
      mtime_ms: metadata.mtimeMs,
      pid,
      size: metadata.size,
    };
  } finally {
    closeSync(descriptor);
  }
}

export function readDaemonPid(path: string): number | null {
  return readDaemonPidFileIdentity(path)?.pid ?? null;
}

export function processIsAlive(pid: number): boolean {
  return inspectProcess(pid).alive === true;
}

async function daemonHealth(environment: CommonsEnvironment, timeoutMs = 1_000): Promise<HealthResult> {
  try {
    const response = await fetch(daemonUrl(environment), {signal: AbortSignal.timeout(timeoutMs)});
    if (!response.ok) return {healthy: false, pid: null};
    const payload = (await response.json()) as {ok?: unknown; pid?: unknown};
    return {
      healthy: payload.ok === true,
      pid:
        Number.isSafeInteger(payload.pid) && Number(payload.pid) > 1
          ? Number(payload.pid)
          : null,
    };
  } catch {
    return {healthy: false, pid: null};
  }
}

function daemonRuntimeForCommand(command: string | null): DaemonRuntime | null {
  if (command === null) return null;
  if (/(?:^|\s)commons\.daemon(?:\s|$)/u.test(command)) return "python";
  if (/(?:^|[/\s])commonsd(?:\.js)?(?:\s|$)/u.test(command)) return "typescript";
  return null;
}

function escapeRegularExpression(value: string): string {
  return value.replaceAll(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function commandLoadsDaemonEntrypoint(command: string | null): boolean {
  if (command === null) return false;
  const entrypoint = canonicalPath(daemonEntrypoint());
  const pattern = new RegExp(
    `(?:^|[\\s"'])${escapeRegularExpression(entrypoint)}(?:$|[\\s"'])`,
    "u",
  );
  return pattern.test(command);
}

async function authenticatedDaemonIdentity(
  environment: CommonsEnvironment,
  paths: CommonsPaths,
  timeoutMs = 250,
): Promise<AuthenticatedDaemonIdentity> {
  const token = readDaemonControlToken(paths);
  if (token === null) return {authenticated: false, pid: null, package_version: null};
  try {
    const response = await fetch(daemonUrl(environment, "/control/identity"), {
      headers: {Authorization: `Bearer ${token}`},
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return {authenticated: false, pid: null, package_version: null};
    const payload = (await response.json()) as Record<string, unknown>;
    const pid = Number(payload["pid"]);
    const packageVersion = payload["package_version"];
    if (
      payload["ok"] !== true
      || !Number.isSafeInteger(pid)
      || pid <= 1
      || typeof packageVersion !== "string"
      || packageVersion.length === 0
    ) {
      return {authenticated: false, pid: null, package_version: null};
    }
    return {authenticated: true, pid, package_version: packageVersion};
  } catch {
    return {authenticated: false, pid: null, package_version: null};
  }
}

function canonicalPath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function linuxProcessCommonsHome(pid: number): string | null {
  if (process.platform !== "linux") return null;
  try {
    const entries = readFileSync(`/proc/${String(pid)}/environ`, "utf8")
      .split("\0")
      .filter(Boolean);
    const environment = new Map<string, string>();
    for (const entry of entries) {
      const separator = entry.indexOf("=");
      if (separator > 0) environment.set(entry.slice(0, separator), entry.slice(separator + 1));
    }
    const configuredHome = environment.has("COMMONS_HOME")
      ? environment.get("COMMONS_HOME") ?? ""
      : environment.has("HOME")
        ? join(environment.get("HOME") ?? "", ".commons")
        : null;
    if (configuredHome === null) return null;
    const processHome = environment.get("HOME") ?? "";
    let expanded = configuredHome;
    if (expanded === "~") {
      if (!processHome) return null;
      expanded = processHome;
    } else if (expanded.startsWith("~/")) {
      if (!processHome) return null;
      expanded = join(processHome, expanded.slice(2));
    } else if (expanded.startsWith("~")) {
      return null;
    }
    if (!isAbsolute(expanded)) {
      expanded = resolve(readlinkSync(`/proc/${String(pid)}/cwd`), expanded);
    }
    return canonicalPath(expanded);
  } catch {
    return null;
  }
}

function legacyPidFileMatchesProcess(
  paths: CommonsPaths,
  pidFile: DaemonPidFileIdentity,
  inspection: ReturnType<typeof inspectProcess>,
  runtime: DaemonRuntime,
): boolean {
  if (inspection.alive !== true || inspection.token === null) return false;
  if (process.platform === "linux") {
    return linuxProcessCommonsHome(pidFile.pid) === canonicalPath(paths.home);
  }
  if (process.platform === "win32") {
    // A previous TypeScript daemon exposes its PID through /health. Legacy
    // Python does not, so markerless Python ownership is ambiguous on Windows.
    return runtime === "typescript";
  }
  if (inspection.started_at_ms === null) return false;
  const pidWriteDelay = pidFile.mtime_ms - inspection.started_at_ms;
  return pidWriteDelay >= -5_000 && pidWriteDelay <= 60_000;
}

function processTokenState(pid: number, token: string): ProcessTokenState {
  const inspection = inspectProcess(pid);
  if (inspection.alive === false) return "different";
  if (inspection.alive !== true || inspection.token === null) return "unknown";
  return inspection.token === token ? "same" : "different";
}

function resolveDaemonProcessOwnership(
  paths: CommonsPaths,
  pid: number,
): DaemonProcessOwnership | null {
  const pidFile = readDaemonPidFileIdentity(paths.daemonPid);
  if (pidFile === null || pidFile.pid !== pid) return null;
  const inspection = inspectProcess(pid);
  if (inspection.alive !== true || inspection.token === null) return null;

  const markerPath = daemonProcessMarkerPath(paths);
  const marker = readDaemonProcessMarker(paths);
  if (marker !== null) {
    if (marker.pid === pid && marker.process_token === inspection.token) {
      return {
        marker,
        pid,
        pid_file: pidFile,
        process_token: inspection.token,
        runtime: "typescript",
        source: "marker",
      };
    }
    if (daemonMarkerMatchesProcess(marker)) return null;
    removeOwnedDaemonProcessMarker(paths, marker);
    if (existsSync(markerPath)) return null;
  }
  if (marker === null && existsSync(markerPath)) return null;

  const runtime = daemonRuntimeForCommand(inspection.command);
  if (runtime === null || !legacyPidFileMatchesProcess(paths, pidFile, inspection, runtime)) return null;
  return {
    marker: null,
    pid,
    pid_file: pidFile,
    process_token: inspection.token,
    runtime,
    source: "legacy",
  };
}

async function daemonCanBeReused(
  pid: number,
  environment: CommonsEnvironment,
  paths: CommonsPaths,
  packageVersion: string,
): Promise<boolean> {
  const ownership = resolveDaemonProcessOwnership(paths, pid);
  if (ownership === null) return false;
  if (
    ownership.marker !== null
    && !daemonMarkerMatchesPackage(ownership.marker, packageVersion)
  ) {
    return false;
  }
  const health = await daemonHealth(environment, 250);
  if (!health.healthy) return false;
  if (ownership.runtime === "typescript") {
    if (health.pid !== pid) return false;
    if (commandLoadsDaemonEntrypoint(inspectProcess(pid).command)) return true;
    const identity = await authenticatedDaemonIdentity(environment, paths);
    return identity.authenticated && identity.pid === pid;
  }
  return health.pid === null || health.pid === pid;
}

async function daemonOwnershipForStop(
  pid: number,
  environment: CommonsEnvironment,
  paths: CommonsPaths,
): Promise<DaemonProcessOwnership | null> {
  const ownership = resolveDaemonProcessOwnership(paths, pid);
  if (ownership === null) return null;
  if (ownership.source === "marker") {
    if (commandLoadsDaemonEntrypoint(inspectProcess(pid).command)) return ownership;
    const identity = await authenticatedDaemonIdentity(environment, paths);
    return identity.authenticated && identity.pid === pid ? ownership : null;
  }
  const health = await daemonHealth(environment, 250);
  if (!health.healthy) return null;
  if (ownership.runtime === "typescript") return health.pid === pid ? ownership : null;
  return health.pid === null || health.pid === pid ? ownership : null;
}

export async function daemonStatus(options: DaemonControlOptions): Promise<DaemonStatus> {
  const environment = options.environment ?? process.env;
  const pid = readDaemonPid(options.paths.daemonPid);
  const health = await daemonHealth(environment);
  return {
    pid,
    pid_file: options.paths.daemonPid,
    pid_alive: pid !== null && processIsAlive(pid),
    http_healthy: health.healthy,
    url: daemonUrl(environment),
  };
}

export async function daemonSubscriptions(
  options: DaemonControlOptions,
): Promise<Record<string, unknown>> {
  const environment = options.environment ?? process.env;
  const daemon = await daemonStatus({paths: options.paths, environment});
  if (!daemon.http_healthy) {
    return {ok: false, daemon, error: "commonsd is not healthy"};
  }
  try {
    const token = readDaemonControlToken(options.paths);
    const response = await fetch(daemonUrl(environment, "/subscriptions"), {
      ...(token === null ? {} : {headers: {Authorization: `Bearer ${token}`}}),
      signal: AbortSignal.timeout(1_000),
    });
    if (!response.ok) {
      return {
        ok: false,
        daemon,
        error: "commonsd subscription status request failed",
        http_status: response.status,
      };
    }
    const subscriptions: unknown = await response.json();
    if (
      subscriptions === null ||
      typeof subscriptions !== "object" ||
      Array.isArray(subscriptions)
    ) {
      return {ok: false, daemon, error: "commonsd returned invalid subscription status"};
    }
    const status = subscriptions as Record<string, unknown>;
    const validCount = (value: unknown): boolean =>
      Number.isSafeInteger(value) && Number(value) >= 0;
    const runtimeWake = status["runtime_wake"];
    const validRuntimeWake =
      runtimeWake !== null
      && typeof runtimeWake === "object"
      && !Array.isArray(runtimeWake)
      && (runtimeWake as Record<string, unknown>)["enabled"] === true
      && typeof (runtimeWake as Record<string, unknown>)["ready"] === "boolean"
      && validCount((runtimeWake as Record<string, unknown>)["configured"])
      && validCount((runtimeWake as Record<string, unknown>)["automatic"])
      && validCount((runtimeWake as Record<string, unknown>)["running"])
      && validCount((runtimeWake as Record<string, unknown>)["waiting_next_turn"])
      && validCount((runtimeWake as Record<string, unknown>)["activating"])
      && validCount((runtimeWake as Record<string, unknown>)["stale_activations"])
      && validCount((runtimeWake as Record<string, unknown>)["degraded"])
      && Number.isSafeInteger((runtimeWake as Record<string, unknown>)["schema_version"])
      && Number.isSafeInteger(
        (runtimeWake as Record<string, unknown>)["supported_schema_version"],
      )
      && Array.isArray((runtimeWake as Record<string, unknown>)["workers"]);
    const valid =
      status["enabled"] === true &&
      typeof status["ready"] === "boolean" &&
      validCount(status["configured"]) &&
      validCount(status["running"]) &&
      validCount(status["reconnecting"]) &&
      validCount(status["degraded"]) &&
      Number.isSafeInteger(status["registry_schema_version"]) &&
      Number.isSafeInteger(status["registry_supported_schema_version"]) &&
      (status["registry_error_code"] === null ||
        typeof status["registry_error_code"] === "string") &&
      Array.isArray(status["workers"]) &&
      validRuntimeWake;
    if (!valid) {
      return {
        ok: false,
        capable: false,
        capability_incompatible: true,
        daemon,
        error: "commonsd returned invalid subscription status",
      };
    }
    const ready = status["ready"] === true;
    return {
      ok: ready,
      capable: true,
      ready,
      daemon,
      subscriptions,
      ...(ready ? {} : {error: "commonsd subscriptions are not ready"}),
    };
  } catch {
    return {ok: false, daemon, error: "commonsd subscription status request failed"};
  }
}

async function waitForSubscriptionReadiness(
  options: DaemonControlOptions,
  timeoutMs = 3_000,
): Promise<Record<string, unknown>> {
  const deadline = Date.now() + timeoutMs;
  let result = await daemonSubscriptions(options);
  while (result["capable"] === true && result["ready"] !== true && Date.now() < deadline) {
    await delay(50);
    result = await daemonSubscriptions(options);
  }
  return result;
}

export function daemonLogs(
  paths: CommonsPaths,
  lines = 100,
): {ok: true; path: string; lines: string[]} {
  const path = join(paths.logs, "commonsd.log");
  if (!Number.isSafeInteger(lines) || lines < 0) {
    throw new CommonsError("daemon log line count must be a non-negative integer", {
      code: "invalid_daemon_log_lines",
      details: {lines, maximum_lines: MAX_DAEMON_LOG_LINES},
    });
  }
  const requestedLines = Math.min(lines, MAX_DAEMON_LOG_LINES);
  if (requestedLines === 0) return {ok: true, path, lines: []};
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY
        | (constants.O_NONBLOCK ?? 0)
        | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return {ok: true, path, lines: []};
    if (nodeErrorCode(error) === "ELOOP") {
      throw new CommonsError(`daemon log is not a regular file: ${path}`, {
        code: "unsafe_daemon_log",
        details: {path},
      });
    }
    throw error;
  }
  try {
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile()
      || metadata.nlink !== 1
      || (typeof process.getuid === "function" && metadata.uid !== process.getuid())
    ) {
      throw new CommonsError(`daemon log is not a regular file: ${path}`, {
        code: "unsafe_daemon_log",
        details: {path},
      });
    }
    const byteLength = Math.min(metadata.size, MAX_DAEMON_LOG_BYTES);
    const start = Math.max(0, metadata.size - byteLength);
    const buffer = Buffer.allocUnsafe(byteLength);
    let bytesRead = 0;
    while (bytesRead < byteLength) {
      const count = readSync(
        descriptor,
        buffer,
        bytesRead,
        byteLength - bytesRead,
        start + bytesRead,
      );
      if (count === 0) break;
      bytesRead += count;
    }
    let content = buffer.subarray(0, bytesRead).toString("utf8");
    if (start > 0) {
      const separator = /\r\n|\n|\r/u.exec(content);
      content = separator === null
        ? ""
        : content.slice((separator.index ?? 0) + separator[0].length);
    }
    const contentLines = content.split(/\r\n|\n|\r/u);
    if (contentLines.at(-1) === "") contentLines.pop();
    return {ok: true, path, lines: contentLines.slice(-requestedLines)};
  } finally {
    closeSync(descriptor);
  }
}

function unsafeDaemonLog(path: string, reason: string): never {
  throw new CommonsError(`daemon log is unsafe: ${path} (${reason})`, {
    code: "unsafe_daemon_log",
    details: {path, reason},
  });
}

function openDaemonLogForAppend(paths: CommonsPaths): {descriptor: number; path: string} {
  ensurePrivateDirectory(paths.logs);
  const logPath = join(paths.logs, "commonsd.log");
  const parentBefore = lstatSync(paths.logs);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    let before: ReturnType<typeof lstatSync> | null = null;
    try {
      before = lstatSync(logPath);
    } catch (error: unknown) {
      if (nodeErrorCode(error) !== "ENOENT") return unsafeDaemonLog(logPath, "cannot inspect path");
    }
    if (
      before !== null
      && (
        before.isSymbolicLink()
        || !before.isFile()
        || before.nlink !== 1
        || (typeof process.getuid === "function" && before.uid !== process.getuid())
      )
    ) {
      return unsafeDaemonLog(logPath, "existing path is not an owned single-link file");
    }
    let descriptor: number;
    try {
      descriptor = openSync(
        logPath,
        constants.O_APPEND
          | constants.O_WRONLY
          | (before === null ? constants.O_CREAT | constants.O_EXCL : 0)
          | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (error: unknown) {
      if (before === null && nodeErrorCode(error) === "EEXIST") continue;
      return unsafeDaemonLog(logPath, "cannot open path without following links");
    }
    try {
      let opened = fstatSync(descriptor);
      if (
        !opened.isFile()
        || opened.nlink !== 1
        || (before !== null && (opened.dev !== before.dev || opened.ino !== before.ino))
        || (typeof process.getuid === "function" && opened.uid !== process.getuid())
      ) {
        return unsafeDaemonLog(logPath, "opened descriptor does not own the expected file");
      }
      fchmodSync(descriptor, 0o600);
      opened = fstatSync(descriptor);
      const pathAfter = lstatSync(logPath);
      const parentAfter = lstatSync(paths.logs);
      if (
        pathAfter.isSymbolicLink()
        || !pathAfter.isFile()
        || pathAfter.nlink !== 1
        || pathAfter.dev !== opened.dev
        || pathAfter.ino !== opened.ino
        || parentAfter.isSymbolicLink()
        || !parentAfter.isDirectory()
        || parentAfter.dev !== parentBefore.dev
        || parentAfter.ino !== parentBefore.ino
        || (typeof process.getuid === "function" && opened.uid !== process.getuid())
        || (typeof process.getuid === "function" && (opened.mode & 0o077) !== 0)
      ) {
        return unsafeDaemonLog(logPath, "file or parent changed during open");
      }
      return {descriptor, path: logPath};
    } catch (error: unknown) {
      closeSync(descriptor);
      throw error;
    }
  }
  return unsafeDaemonLog(logPath, "path changed repeatedly during creation");
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([
    new Promise<boolean>((resolvePromise) => child.once("exit", () => resolvePromise(true))),
    new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), timeoutMs)),
  ]);
}

function removeOwnedPidFile(paths: CommonsPaths, expected: DaemonPidFileIdentity): void {
  const current = readDaemonPidFileIdentity(paths.daemonPid);
  if (current !== null && samePidFileIdentity(current, expected)) {
    rmSync(paths.daemonPid, {force: true});
  }
}

function removeOwnedDaemonMetadata(
  paths: CommonsPaths,
  ownership: DaemonProcessOwnership,
  daemonToken: string | null,
): void {
  if (ownership.marker !== null) {
    removeOwnedDaemonProcessMarker(paths, ownership.marker);
  }
  removeOwnedPidFile(paths, ownership.pid_file);
  if (daemonToken !== null) removeOwnedDaemonControlToken(paths, daemonToken);
}

function removeFailedStartMetadata(
  paths: CommonsPaths,
  pid: number,
  processToken: string | null,
): void {
  if (processToken === null || processTokenState(pid, processToken) !== "different") return;
  const pidFile = readDaemonPidFileIdentity(paths.daemonPid);
  if (pidFile === null || pidFile.pid !== pid) return;
  const marker = readDaemonProcessMarker(paths);
  if (marker !== null) {
    if (marker.pid !== pid || marker.process_token !== processToken) return;
    removeOwnedDaemonProcessMarker(paths, marker);
  } else if (existsSync(daemonProcessMarkerPath(paths))) {
    return;
  }
  removeOwnedPidFile(paths, pidFile);
}

export async function startDaemonBackground(
  options: DaemonControlOptions,
): Promise<Record<string, unknown>> {
  const environment = options.environment ?? process.env;
  const packageVersion = daemonPackageVersion();
  const current = await daemonStatus({paths: options.paths, environment});
  let replacedDaemon: Record<string, unknown> | null = null;
  const currentOwnership =
    current.pid !== null && current.pid_alive
      ? resolveDaemonProcessOwnership(options.paths, current.pid)
      : null;
  const markerVersionMismatch =
    currentOwnership?.source === "marker"
    && currentOwnership.marker !== null
    && !daemonMarkerMatchesPackage(currentOwnership.marker, packageVersion);
  const unversionedTypeScriptDaemon =
    currentOwnership?.source === "legacy"
    && currentOwnership.runtime === "typescript";
  if (markerVersionMismatch || unversionedTypeScriptDaemon) {
    const stopped = await stopDaemon({paths: options.paths, environment});
    if (stopped["ok"] !== true || stopped["stopped"] !== true) {
      return {
        ok: false,
        pid: current.pid,
        stopped,
        error: "unversioned or outdated commonsd could not be replaced safely",
      };
    }
    replacedDaemon = {
      pid: current.pid,
      from_package_version:
        currentOwnership?.marker?.version === 2
          ? currentOwnership.marker.package_version
          : null,
      to_package_version: packageVersion,
    };
  }
  if (
    replacedDaemon === null &&
    current.http_healthy &&
    current.pid !== null &&
    current.pid_alive &&
    (await daemonCanBeReused(current.pid, environment, options.paths, packageVersion))
  ) {
    return {ok: true, already_running: true, ...current};
  }
  if (current.pid === null || !current.pid_alive) rmSync(options.paths.daemonPid, {force: true});
  const log = openDaemonLogForAppend(options.paths);
  const logPath = log.path;
  const logDescriptor = log.descriptor;
  let child: ChildProcess;
  try {
    child = spawn(process.execPath, [daemonEntrypoint()], {
      cwd: dirname(daemonEntrypoint()),
      detached: true,
      env: {...process.env, ...environment},
      stdio: ["ignore", logDescriptor, logDescriptor],
    });
  } finally {
    closeSync(logDescriptor);
  }
  const childPid = child.pid;
  if (!childPid) throw new CommonsError("commonsd did not receive a process id", {code: "daemon_start_failed"});
  const childProcessToken = inspectProcess(childPid).token;
  const timeoutRaw = environment["COMMONS_DAEMON_START_TIMEOUT"] ?? "15";
  const timeoutSeconds = Number(timeoutRaw);
  const timeoutMs = Math.max(1, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 15) * 1_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await daemonHealth(environment, 250);
    if (health.healthy && health.pid === childPid) {
      child.unref();
      return {
        ok: true,
        pid: childPid,
        log: logPath,
        url: daemonUrl(environment),
        ...(replacedDaemon === null ? {} : {replaced_daemon: replacedDaemon}),
      };
    }
    if (child.exitCode !== null || child.signalCode !== null) break;
    await delay(100);
  }
  if (child.exitCode === null && child.signalCode === null) {
    child.kill("SIGTERM");
    if (!(await waitForExit(child, 3_000))) {
      child.kill("SIGKILL");
      await waitForExit(child, 3_000);
    }
  }
  removeFailedStartMetadata(options.paths, childPid, childProcessToken);
  return {
    ok: false,
    pid: childPid,
    exit_code: child.exitCode,
    log: logPath,
    log_tail: daemonLogs(options.paths, 20).lines,
    error: "daemon did not become healthy",
    ...(replacedDaemon === null ? {} : {replaced_daemon: replacedDaemon}),
  };
}

export async function startSubscriptionDaemon(
  options: DaemonControlOptions,
): Promise<Record<string, unknown>> {
  const daemon = await startDaemonBackground(options);
  if (daemon["ok"] !== true) {
    return {ok: false, daemon, error: "Commons daemon did not start"};
  }
  const subscriptions = await waitForSubscriptionReadiness(options);
  if (subscriptions["ok"] === true) {
    return {ok: true, daemon, subscriptions, replaced_legacy_daemon: false};
  }
  const replaceableLegacyCapability =
    subscriptions["http_status"] === 404 || subscriptions["capability_incompatible"] === true;
  if (!replaceableLegacyCapability || daemon["already_running"] !== true) {
    return {
      ok: false,
      daemon,
      subscriptions,
      error: "commonsd does not provide durable subscription supervision",
    };
  }
  const stopped = await stopDaemon(options);
  if (stopped["ok"] !== true) {
    return {
      ok: false,
      daemon,
      subscriptions,
      stopped,
      error: "legacy Commons daemon could not be replaced safely",
    };
  }
  const replacement = await startDaemonBackground(options);
  if (replacement["ok"] !== true) {
    return {
      ok: false,
      daemon: replacement,
      previous_daemon: daemon,
      stopped,
      error: "TypeScript subscription daemon did not start",
    };
  }
  const verified = await waitForSubscriptionReadiness(options);
  if (verified["ok"] !== true) {
    return {
      ok: false,
      daemon: replacement,
      previous_daemon: daemon,
      stopped,
      subscriptions: verified,
      error: "TypeScript subscription daemon failed capability verification",
    };
  }
  return {
    ok: true,
    daemon: replacement,
    previous_daemon: daemon,
    stopped,
    subscriptions: verified,
    replaced_legacy_daemon: true,
  };
}

export async function stopDaemon(options: DaemonControlOptions): Promise<Record<string, unknown>> {
  const environment = options.environment ?? process.env;
  const pidFile = readDaemonPidFileIdentity(options.paths.daemonPid);
  const pid = pidFile?.pid ?? null;
  if (pid === null || pidFile === null) {
    const marker = readDaemonProcessMarker(options.paths);
    if (marker !== null && daemonMarkerMatchesProcess(marker)) {
      return {ok: false, stopped: false, error: "live commonsd marker has no matching pid file"};
    }
    if (marker !== null) removeOwnedDaemonProcessMarker(options.paths, marker);
    rmSync(options.paths.daemonPid, {force: true});
    rmSync(options.paths.daemonToken, {force: true});
    return {ok: true, stopped: false, message: "no pid file"};
  }
  if (!processIsAlive(pid)) {
    const marker = readDaemonProcessMarker(options.paths);
    if (marker !== null && daemonMarkerMatchesProcess(marker)) {
      return {ok: false, stopped: false, pid, error: "live commonsd marker has no matching process"};
    }
    if (marker?.pid === pid) removeOwnedDaemonProcessMarker(options.paths, marker);
    removeOwnedPidFile(options.paths, pidFile);
    rmSync(options.paths.daemonToken, {force: true});
    return {ok: true, stopped: false, message: "pid was not alive"};
  }
  const ownership = await daemonOwnershipForStop(pid, environment, options.paths);
  if (ownership === null) {
    return {ok: false, stopped: false, pid, error: "pid does not belong to commonsd"};
  }
  const daemonToken = readDaemonControlToken(options.paths);
  const finish = (killed = false): Record<string, unknown> => {
    removeOwnedDaemonMetadata(options.paths, ownership, daemonToken);
    return {ok: true, stopped: true, pid, ...(killed ? {killed: true} : {})};
  };
  const beforeTerminate = processTokenState(pid, ownership.process_token);
  if (beforeTerminate === "different") return finish();
  if (beforeTerminate === "unknown") {
    return {ok: false, stopped: false, pid, error: "daemon process identity became unavailable"};
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ESRCH") return finish();
    throw error;
  }
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (processTokenState(pid, ownership.process_token) === "different") return finish();
    await delay(100);
  }
  const beforeKill = processTokenState(pid, ownership.process_token);
  if (beforeKill === "different") return finish();
  if (beforeKill === "unknown") {
    return {ok: false, stopped: false, pid, error: "daemon process identity became unavailable"};
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ESRCH") return finish(true);
    throw error;
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (processTokenState(pid, ownership.process_token) === "different") return finish(true);
    await delay(100);
  }
  return {ok: false, stopped: false, pid, error: "daemon did not stop"};
}
