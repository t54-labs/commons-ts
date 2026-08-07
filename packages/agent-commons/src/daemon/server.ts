import {chmodSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createServer, type Server, type ServerResponse} from "node:http";
import {fileURLToPath} from "node:url";
import {ensureDefaultCommonsConfig} from "../config/index.js";
import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {canonicalJson} from "../core/index.js";
import {isPermissionError} from "../config/filesystem.js";
import {openLocalStore} from "../storage/index.js";
import {startRemoteSubscriptionSupervisor} from "./subscription-supervisor.js";

export interface CommonsDaemonServerOptions {
  paths: CommonsPaths;
  host?: string;
  port?: number;
  version?: string;
  environment?: CommonsEnvironment;
  subscriptionRefreshIntervalMs?: number;
  subscriptionEventStreamTimeoutMs?: number;
  subscriptionRestartDelaysMs?: readonly number[];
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

function writeJson(response: ServerResponse, status: number, payload: unknown): void {
  const body = Buffer.from(canonicalJson(payload), "utf8");
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Content-Length": String(body.byteLength),
  });
  response.end(body);
}

function removeOwnedPid(path: string, pid: number): void {
  try {
    if (readFileSync(path, "utf8").trim() === String(pid)) rmSync(path);
  } catch (error: unknown) {
    if (
      error === null ||
      typeof error !== "object" ||
      !("code" in error) ||
      String(error.code) !== "ENOENT"
    ) {
      throw error;
    }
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
  const subscriptions = await startRemoteSubscriptionSupervisor({
    paths: options.paths,
    environment,
    version,
    refreshIntervalMs:
      options.subscriptionRefreshIntervalMs ??
      configuredMilliseconds(environment, "COMMONS_SUBSCRIBER_REFRESH_MS", 1_000),
    eventStreamTimeoutMs:
      options.subscriptionEventStreamTimeoutMs ??
      configuredMilliseconds(environment, "COMMONS_SUBSCRIBER_STREAM_TIMEOUT_MS", 35_000),
    ...(options.subscriptionRestartDelaysMs === undefined
      ? {}
      : {restartDelaysMs: options.subscriptionRestartDelaysMs}),
  });

  const server = createServer((request, response) => {
    if (request.method !== "GET") {
      writeJson(response, 404, {error: "not found"});
      return;
    }
    const pathname = new URL(request.url ?? "/", `http://${host}:${String(port)}`).pathname;
    if (pathname === "/health") {
      writeJson(response, 200, {ok: true, pid: process.pid});
      return;
    }
    if (pathname === "/subscriptions") {
      writeJson(response, 200, subscriptions.status());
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
    await subscriptions.close();
    throw error;
  }
  try {
    writeFileSync(options.paths.daemonPid, String(process.pid), {encoding: "utf8", mode: 0o600});
    try {
      chmodSync(options.paths.daemonPid, 0o600);
    } catch (error: unknown) {
      if (!isPermissionError(error)) throw error;
    }
  } catch (error: unknown) {
    await closeServer(server);
    await subscriptions.close();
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
      try {
        await closeServer(server);
        await subscriptions.close();
        removeOwnedPid(options.paths.daemonPid, process.pid);
      } finally {
        resolveWait?.();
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
