import {chmodSync, readFileSync, rmSync} from "node:fs";
import {createServer, type Server, type ServerResponse} from "node:http";
import {fileURLToPath} from "node:url";
import {ensureDefaultCommonsConfig} from "../config/index.js";
import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {canonicalJson} from "../core/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {openLocalStore} from "../storage/index.js";
import {startRemoteSubscriptionSupervisor} from "./subscription-supervisor.js";
import type {RunningRemoteSubscriptionSupervisor} from "./subscription-supervisor.js";
import {startRuntimeWakeSupervisor} from "./runtime-wake-supervisor.js";
import type {RunningRuntimeWakeSupervisor} from "./runtime-wake-supervisor.js";
import {readBoundedDaemonTextFile} from "./bounded-file.js";
import {
  createDaemonControlToken,
  daemonControlTokenMatches,
  removeOwnedDaemonControlToken,
} from "./control-token.js";
import {
  type DaemonProcessMarker,
  removeOwnedDaemonProcessMarker,
  writeDaemonPidFile,
  writeDaemonProcessMarker,
} from "./process-marker.js";

export interface CommonsDaemonServerOptions {
  paths: CommonsPaths;
  host?: string;
  port?: number;
  version?: string;
  environment?: CommonsEnvironment;
  subscriptionRefreshIntervalMs?: number;
  subscriptionEventStreamTimeoutMs?: number;
  subscriptionRestartDelaysMs?: readonly number[];
  runtimeWakePollIntervalMs?: number;
  runtimeWakeConcurrency?: number;
  runtimeWakeAllowedEnvironmentKeys?: readonly string[];
  stdout?(value: string): void;
}

export interface RunningCommonsDaemon {
  readonly host: string;
  readonly port: number;
  readonly url: string;
  close(): Promise<void>;
  wait(): Promise<void>;
}

function packageVersion(): string {
  const path = fileURLToPath(new URL("../../package.json", import.meta.url));
  const payload = JSON.parse(readFileSync(path, "utf8")) as {version?: unknown};
  if (typeof payload.version !== "string" || payload.version.length === 0) {
    throw new Error(`package metadata has no version: ${path}`);
  }
  return payload.version;
}

function configuredMilliseconds(
  environment: CommonsEnvironment,
  name: string,
  fallback: number,
): number {
  const raw = environment[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function configuredList(environment: CommonsEnvironment, name: string): string[] {
  const raw = environment[name];
  if (raw === undefined || raw.trim() === "") return [];
  return [...new Set(raw.split(",").map((value) => value.trim()).filter(Boolean))];
}

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(canonicalJson(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.byteLength),
  });
  response.end(body);
}

function removeOwnedPid(path: string, pid: number): void {
  if (readBoundedDaemonTextFile(path, 64)?.trim() === String(pid)) {
    rmSync(path, {force: true});
  }
}

async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolvePromise, reject) => {
    server.close((error) => (error ? reject(error) : resolvePromise()));
    server.closeIdleConnections();
  });
}

export async function startCommonsDaemonServer(
  options: CommonsDaemonServerOptions,
): Promise<RunningCommonsDaemon> {
  const host = options.host ?? "127.0.0.1";
  const port = options.port ?? 8765;
  const version = options.version ?? packageVersion();
  const stdout = options.stdout ?? ((value: string) => process.stdout.write(value));
  const environment = options.environment ?? process.env;
  ensureDefaultCommonsConfig(options.paths);
  const initializedStore = openLocalStore({paths: options.paths});
  initializedStore.close();
  let runtimeWakeNotify: ((scope: {
    remote: string;
    project: string;
    subscriber: string;
  }) => void) | null = null;
  const subscriptions: RunningRemoteSubscriptionSupervisor =
    await startRemoteSubscriptionSupervisor({
      paths: options.paths,
      environment,
      version,
      refreshIntervalMs:
        options.subscriptionRefreshIntervalMs
        ?? configuredMilliseconds(environment, "COMMONS_SUBSCRIBER_REFRESH_MS", 1_000),
      eventStreamTimeoutMs:
        options.subscriptionEventStreamTimeoutMs
        ?? configuredMilliseconds(environment, "COMMONS_SUBSCRIBER_STREAM_TIMEOUT_MS", 35_000),
      ...(options.subscriptionRestartDelaysMs === undefined
        ? {}
        : {restartDelaysMs: options.subscriptionRestartDelaysMs}),
      onWakeReconciled: (scope) => runtimeWakeNotify?.(scope),
    });
  let runtimeWakes: RunningRuntimeWakeSupervisor;
  try {
    runtimeWakes = await startRuntimeWakeSupervisor({
      paths: options.paths,
      environment,
      pollIntervalMs:
        options.runtimeWakePollIntervalMs
        ?? configuredMilliseconds(environment, "COMMONS_RUNTIME_WAKE_POLL_MS", 1_000),
      concurrency:
        options.runtimeWakeConcurrency
        ?? configuredMilliseconds(environment, "COMMONS_RUNTIME_WAKE_CONCURRENCY", 2),
      allowedEnvironmentKeys:
        options.runtimeWakeAllowedEnvironmentKeys
        ?? configuredList(environment, "COMMONS_RUNTIME_WAKE_ALLOWED_ENV_KEYS"),
      getSubscriptionTarget: (scope) => subscriptions.getTarget(scope),
    });
    runtimeWakeNotify = (scope) => runtimeWakes.notify(scope);
  } catch (error: unknown) {
    await subscriptions.close();
    throw error;
  }
  let daemonToken: string | null = null;
  let daemonMarker: DaemonProcessMarker | null = null;
  let startupComplete = false;
  let closing = false;

  const server = createServer((request, response) => {
    if (request.method !== "GET") {
      writeJson(response, 404, {error: "not found"});
      return;
    }
    const pathname = new URL(request.url ?? "/", `http://${host}:${String(port)}`).pathname;
    if (pathname === "/health") {
      writeJson(response, startupComplete && !closing ? 200 : 503, {
        ok: startupComplete && !closing,
        pid: process.pid,
      });
      return;
    }
    if (pathname === "/ready") {
      const status = subscriptions.status();
      const runtimeWakeStatus = runtimeWakes.status();
      const ready = startupComplete && !closing && status.ready && runtimeWakeStatus.ready;
      writeJson(response, ready ? 200 : 503, {
        ok: ready,
        pid: process.pid,
        ready,
        ...(!startupComplete
          ? {reason: "daemon_starting"}
          : closing
            ? {reason: "daemon_stopping"}
            : status.readiness_error_code !== null
              ? {reason: status.readiness_error_code}
              : runtimeWakeStatus.readiness_error_code === null
                ? {}
                : {reason: runtimeWakeStatus.readiness_error_code}),
        subscriptions: {
          configured: status.configured,
          running: status.running,
          reconnecting: status.reconnecting,
          degraded: status.degraded,
        },
        runtime_wake: {
          configured: runtimeWakeStatus.configured,
          automatic: runtimeWakeStatus.automatic,
          running: runtimeWakeStatus.running,
          waiting_next_turn: runtimeWakeStatus.waiting_next_turn,
          activating: runtimeWakeStatus.activating,
          degraded: runtimeWakeStatus.degraded,
        },
      });
      return;
    }
    if (pathname === "/subscriptions") {
      const authorization = String(request.headers.authorization ?? "");
      if (daemonToken === null || !daemonControlTokenMatches(daemonToken, authorization)) {
        writeJson(response, 401, {error: "unauthorized"});
        return;
      }
      const status = subscriptions.status();
      const runtimeWakeStatus = runtimeWakes.status();
      writeJson(response, 200, {
        ...status,
        ready: status.ready && runtimeWakeStatus.ready,
        readiness_error_code:
          status.readiness_error_code ?? runtimeWakeStatus.readiness_error_code,
        runtime_wake: runtimeWakeStatus,
      });
      return;
    }
    if (pathname === "/control/identity") {
      const authorization = String(request.headers.authorization ?? "");
      if (daemonToken === null || !daemonControlTokenMatches(daemonToken, authorization)) {
        writeJson(response, 401, {error: "unauthorized"});
        return;
      }
      writeJson(response, 200, {
        ok: startupComplete && !closing,
        pid: process.pid,
        package_version: version,
      });
      return;
    }
    if (pathname !== "/status" && pathname !== "/events") {
      writeJson(response, 404, {error: "not found"});
      return;
    }
    let store;
    try {
      store = openLocalStore({paths: options.paths});
      writeJson(
        response,
        200,
        pathname === "/status"
          ? store.currentStatus(version)
          : {events: store.auditRecent(100)},
      );
    } catch {
      writeJson(response, 500, {error: "internal error"});
    } finally {
      store?.close();
    }
  });

  try {
    await new Promise<void>((resolvePromise, reject) => {
      server.once("error", reject);
      server.listen(port, host, () => {
        server.off("error", reject);
        resolvePromise();
      });
    });
  } catch (error: unknown) {
    try {
      await subscriptions.close();
    } finally {
      await runtimeWakes.close();
    }
    throw error;
  }
  try {
    daemonToken = createDaemonControlToken(options.paths);
    writeDaemonPidFile(options.paths, process.pid);
    try {
      chmodSync(options.paths.daemonPid, 0o600);
    } catch (error: unknown) {
      if (!isPermissionError(error)) throw error;
    }
    daemonMarker = writeDaemonProcessMarker(options.paths, process.pid, version);
    startupComplete = true;
  } catch (error: unknown) {
    try {
      await closeServer(server);
    } finally {
      try {
        await subscriptions.close();
      } finally {
        try {
          await runtimeWakes.close();
        } finally {
          removeOwnedPid(options.paths.daemonPid, process.pid);
          if (daemonMarker !== null) {
            removeOwnedDaemonProcessMarker(options.paths, daemonMarker);
          }
          if (daemonToken !== null) removeOwnedDaemonControlToken(options.paths, daemonToken);
        }
      }
    }
    throw error;
  }
  const url = `http://${host}:${String(port)}`;
  stdout(`commonsd listening on ${url}\n`);
  let closePromise: Promise<void> | null = null;
  let resolveWait: (() => void) | null = null;
  const waitPromise = new Promise<void>((resolvePromise) => {
    resolveWait = resolvePromise;
  });
  async function close(): Promise<void> {
    closePromise ??= (async () => {
      closing = true;
      try {
        await closeServer(server);
      } finally {
        try {
          await subscriptions.close();
        } finally {
          try {
            await runtimeWakes.close();
          } finally {
            removeOwnedPid(options.paths.daemonPid, process.pid);
            if (daemonMarker !== null) {
              removeOwnedDaemonProcessMarker(options.paths, daemonMarker);
            }
            if (daemonToken !== null) removeOwnedDaemonControlToken(options.paths, daemonToken);
            resolveWait?.();
          }
        }
      }
    })();
    await closePromise;
  }
  return {host, port, url, close, wait: () => waitPromise};
}

export async function runCommonsDaemonUntilSignal(
  options: CommonsDaemonServerOptions,
): Promise<void> {
  const daemon = await startCommonsDaemonServer(options);
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    void daemon.close().catch(() => {
      process.exitCode = 1;
    });
  };
  process.once("SIGINT", shutdown);
  process.once("SIGTERM", shutdown);
  try {
    await daemon.wait();
  } finally {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
    await daemon.close();
  }
}
