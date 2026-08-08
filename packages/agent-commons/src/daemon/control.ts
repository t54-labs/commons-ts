import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  chmodSync,
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
} from "node:fs";
import {dirname, join} from "node:path";
import {fileURLToPath} from "node:url";
import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";
import {readDaemonControlToken, removeOwnedDaemonControlToken} from "./control-token.js";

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

type DaemonRuntime = "python" | "typescript";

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

export function readDaemonPid(path: string): number | null {
  let raw: string;
  try {
    raw = readFileSync(path, "utf8").trim();
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw error;
  }
  if (!/^\d+$/u.test(raw)) return null;
  const pid = Number(raw);
  return Number.isSafeInteger(pid) && pid > 1 ? pid : null;
}

export function processIsAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return nodeErrorCode(error) === "EPERM";
  }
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

function daemonRuntimeForProcess(pid: number): DaemonRuntime | null {
  if (process.platform === "win32") return null;
  const result = spawnSync("ps", ["-p", String(pid), "-o", "command="], {
    encoding: "utf8",
    timeout: 1_000,
  });
  if (result.status !== 0) return null;
  if (/(?:^|\s)commons\.daemon(?:\s|$)/u.test(result.stdout)) return "python";
  if (/(?:^|[/\s])commonsd(?:\.js)?(?:\s|$)/u.test(result.stdout)) return "typescript";
  return null;
}

async function daemonCanBeReused(
  pid: number,
  environment: CommonsEnvironment,
): Promise<boolean> {
  const health = await daemonHealth(environment, 250);
  if (!health.healthy) return false;
  if (process.platform === "win32") return health.pid === pid;
  const runtime = daemonRuntimeForProcess(pid);
  if (runtime === "typescript") return health.pid === pid;
  return runtime === "python" && (health.pid === null || health.pid === pid);
}

async function processBelongsToDaemon(
  pid: number,
  environment: CommonsEnvironment,
): Promise<boolean> {
  const health = await daemonHealth(environment, 250);
  if (process.platform === "win32") return health.healthy && health.pid === pid;
  const runtime = daemonRuntimeForProcess(pid);
  if (runtime === null) return false;
  if (!health.healthy) return true;
  if (runtime === "typescript") return health.pid === pid;
  return health.pid === null || health.pid === pid;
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
  let content: string;
  try {
    content = readFileSync(path, "utf8");
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return {ok: true, path, lines: []};
    throw error;
  }
  const contentLines = content.split(/\r\n|\n|\r/u);
  if (contentLines.at(-1) === "") contentLines.pop();
  return {ok: true, path, lines: contentLines.slice(-lines)};
}

async function waitForExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null || child.signalCode !== null) return true;
  return Promise.race([
    new Promise<boolean>((resolvePromise) => child.once("exit", () => resolvePromise(true))),
    new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), timeoutMs)),
  ]);
}

function removePidIfOwned(path: string, pid: number): void {
  try {
    if (readFileSync(path, "utf8").trim() === String(pid)) rmSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) !== "ENOENT") throw error;
  }
}

export async function startDaemonBackground(
  options: DaemonControlOptions,
): Promise<Record<string, unknown>> {
  const environment = options.environment ?? process.env;
  const current = await daemonStatus({paths: options.paths, environment});
  if (
    current.http_healthy &&
    current.pid !== null &&
    current.pid_alive &&
    (await daemonCanBeReused(current.pid, environment))
  ) {
    return {ok: true, already_running: true, ...current};
  }
  if (current.pid === null || !current.pid_alive) rmSync(options.paths.daemonPid, {force: true});
  mkdirSync(options.paths.logs, {mode: 0o700, recursive: true});
  try {
    chmodSync(options.paths.logs, 0o700);
  } catch (error: unknown) {
    if (!isPermissionError(error)) throw error;
  }
  const logPath = join(options.paths.logs, "commonsd.log");
  const logDescriptor = openSync(logPath, "a", 0o600);
  let child: ChildProcess;
  try {
    try {
      chmodSync(logPath, 0o600);
    } catch (error: unknown) {
      if (!isPermissionError(error)) throw error;
    }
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
  const timeoutRaw = environment["COMMONS_DAEMON_START_TIMEOUT"] ?? "15";
  const timeoutSeconds = Number(timeoutRaw);
  const timeoutMs = Math.max(1, Number.isFinite(timeoutSeconds) ? timeoutSeconds : 15) * 1_000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const health = await daemonHealth(environment, 250);
    if (health.healthy && health.pid === childPid) {
      child.unref();
      return {ok: true, pid: childPid, log: logPath, url: daemonUrl(environment)};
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
  removePidIfOwned(options.paths.daemonPid, childPid);
  return {
    ok: false,
    pid: childPid,
    exit_code: child.exitCode,
    log: logPath,
    log_tail: daemonLogs(options.paths, 20).lines,
    error: "daemon did not become healthy",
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
  const pid = readDaemonPid(options.paths.daemonPid);
  if (pid === null) {
    rmSync(options.paths.daemonPid, {force: true});
    rmSync(options.paths.daemonToken, {force: true});
    return {ok: true, stopped: false, message: "no pid file"};
  }
  if (!processIsAlive(pid)) {
    rmSync(options.paths.daemonPid, {force: true});
    rmSync(options.paths.daemonToken, {force: true});
    return {ok: true, stopped: false, message: "pid was not alive"};
  }
  if (!(await processBelongsToDaemon(pid, environment))) {
    return {ok: false, stopped: false, pid, error: "pid does not belong to commonsd"};
  }
  const daemonToken = readDaemonControlToken(options.paths);
  process.kill(pid, "SIGTERM");
  for (let attempt = 0; attempt < 40; attempt += 1) {
    if (!processIsAlive(pid)) {
      removePidIfOwned(options.paths.daemonPid, pid);
      if (daemonToken !== null) removeOwnedDaemonControlToken(options.paths, daemonToken);
      return {ok: true, stopped: true, pid};
    }
    await delay(100);
  }
  try {
    process.kill(pid, "SIGKILL");
  } catch (error: unknown) {
    if (nodeErrorCode(error) !== "ESRCH") throw error;
  }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (!processIsAlive(pid)) {
      removePidIfOwned(options.paths.daemonPid, pid);
      if (daemonToken !== null) removeOwnedDaemonControlToken(options.paths, daemonToken);
      return {ok: true, stopped: true, pid, killed: true};
    }
    await delay(100);
  }
  return {ok: false, stopped: false, pid, error: "daemon did not stop"};
}
