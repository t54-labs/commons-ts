import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createServer as createHttpServer} from "node:http";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

interface Invocation {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");
const commonsDaemon = join(packageRoot, "dist", "cli", "commonsd.js");
const temporaryDirectories: string[] = [];
const foregroundProcesses: ChildProcess[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-daemon-process-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test socket has no TCP address");
  const port = address.port;
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return port;
}

function invoke(home: string, port: number, ...argv: string[]): Invocation {
  const result = spawnSync(process.execPath, [commonsCli, ...argv, "--json"], {
    cwd: home,
    encoding: "utf8",
    env: {
      ...process.env,
      COMMONS_HOME: home,
      COMMONS_DAEMON_PORT: String(port),
      COMMONS_DAEMON_START_TIMEOUT: "3",
    },
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  return {exitCode: result.status, stdout: result.stdout, stderr: result.stderr};
}

function invokeJson<T = Record<string, unknown>>(
  home: string,
  port: number,
  ...argv: string[]
): T {
  const result = invoke(home, port, ...argv);
  if (result.exitCode !== 0) {
    throw new Error(`CLI failed (${String(result.exitCode)}): ${result.stdout}\n${result.stderr}`);
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as T;
}

async function waitForHealth(url: string, expected: boolean): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      const response = await fetch(`${url}/health`, {signal: AbortSignal.timeout(100)});
      if (response.ok === expected) return;
    } catch {
      if (!expected) return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`daemon health did not become ${String(expected)}`);
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const stopped = await Promise.race([
    new Promise<boolean>((resolvePromise) => child.once("exit", () => resolvePromise(true))),
    new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), 2_000)),
  ]);
  if (stopped) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
}

async function waitForOutput(
  child: ChildProcess,
  output: () => string,
  predicate: (value: string) => boolean,
): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (predicate(output())) return;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`process exited before expected output: ${output()}`);
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for process output: ${output()}`);
}

afterEach(async () => {
  for (const child of foregroundProcesses.splice(0)) await stopChild(child);
  for (const directory of temporaryDirectories.splice(0)) {
    const pidPath = join(directory, "commonsd.pid");
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The process already stopped.
        }
      }
    }
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("commonsd real process lifecycle", () => {
  it("serves foreground health and removes only its own PID on SIGTERM", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const child = spawn(process.execPath, [commonsDaemon], {
      cwd: home,
      env: {...process.env, COMMONS_HOME: home, COMMONS_DAEMON_PORT: String(port)},
      stdio: ["ignore", "pipe", "pipe"],
    });
    foregroundProcesses.push(child);
    await waitForHealth(url, true);

    const health = (await (await fetch(`${url}/health`)).json()) as Record<string, unknown>;
    expect(health).toEqual({ok: true, pid: child.pid});
    expect((await (await fetch(`${url}/status`)).json()) as Record<string, unknown>).toMatchObject({
      version: "0.5.0-alpha.0",
      agents: [],
    });
    expect((await (await fetch(`${url}/events`)).json()) as Record<string, unknown>).toEqual({
      events: [],
    });
    expect(readFileSync(join(home, "commonsd.pid"), "utf8")).toBe(String(child.pid));

    child.kill("SIGTERM");
    const exit = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
      (resolvePromise, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => {
          resolvePromise({code, signal});
        });
      },
    );
    expect(exit).toEqual({code: 0, signal: null});
    await waitForHealth(url, false);
    expect(existsSync(join(home, "commonsd.pid"))).toBe(false);
  });

  it("runs CLI foreground mode and exits cleanly on SIGINT", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const child = spawn(
      process.execPath,
      [commonsCli, "daemon", "start", "--foreground", "--json"],
      {
        cwd: home,
        env: {...process.env, COMMONS_HOME: home, COMMONS_DAEMON_PORT: String(port)},
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    foregroundProcesses.push(child);
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
    await waitForHealth(url, true);

    child.kill("SIGINT");
    const exit = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
      (resolvePromise, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolvePromise({code, signal}));
      },
    );
    expect(exit).toEqual({code: 0, signal: null});
    expect(stderr.join("")).toBe("");
    expect(stdout.join("")).toContain(`commonsd listening on ${url}`);
    expect(stdout.join("")).toContain('"ok": true');
    expect(existsSync(join(home, "commonsd.pid"))).toBe(false);
  });

  it("starts, reports, reuses, logs, and stops one healthy background daemon", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    const url = `http://127.0.0.1:${String(port)}`;

    const started = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
    expect(started).toMatchObject({ok: true, pid: expect.any(Number), url: `${url}/health`});
    await waitForHealth(url, true);
    const status = invokeJson<Record<string, unknown>>(home, port, "daemon", "status");
    expect(status).toEqual({
      pid: started["pid"],
      pid_file: join(home, "commonsd.pid"),
      pid_alive: true,
      http_healthy: true,
      url: `${url}/health`,
    });
    const reused = invokeJson<Record<string, unknown>>(home, port, "up");
    expect(reused).toMatchObject({
      ok: true,
      daemon: {already_running: true, pid: started["pid"], http_healthy: true},
      status: {version: "0.5.0-alpha.0"},
    });
    const logs = invokeJson<{ok: boolean; path: string; lines: string[]}>(
      home,
      port,
      "daemon",
      "logs",
      "--lines",
      "20",
    );
    expect(logs).toMatchObject({ok: true, path: join(home, "logs", "commonsd.log")});
    expect(logs.lines.join("\n")).toContain(`commonsd listening on ${url}`);

    expect(invokeJson(home, port, "daemon", "stop")).toMatchObject({
      ok: true,
      stopped: true,
      pid: started["pid"],
    });
    await waitForHealth(url, false);
    expect(invokeJson(home, port, "daemon", "stop")).toEqual({
      ok: true,
      stopped: false,
      message: "no pid file",
    });
  });

  it("removes stale PID files but refuses to signal an unrelated live process", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    invokeJson(home, port, "init");
    const pidPath = join(home, "commonsd.pid");

    writeFileSync(pidPath, "not-a-pid", "utf8");
    expect(invokeJson(home, port, "daemon", "status")).toMatchObject({
      pid: null,
      pid_alive: false,
      http_healthy: false,
    });
    expect(invokeJson(home, port, "daemon", "stop")).toEqual({
      ok: true,
      stopped: false,
      message: "no pid file",
    });
    expect(existsSync(pidPath)).toBe(false);

    writeFileSync(pidPath, "999999999", "utf8");
    expect(invokeJson(home, port, "daemon", "stop")).toEqual({
      ok: true,
      stopped: false,
      message: "pid was not alive",
    });
    expect(existsSync(pidPath)).toBe(false);

    writeFileSync(pidPath, String(process.pid), "utf8");
    const refused = invoke(home, port, "daemon", "stop");
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      stopped: false,
      pid: process.pid,
      error: "pid does not belong to commonsd",
    });
    expect(existsSync(pidPath)).toBe(true);
    rmSync(pidPath);

    const spoof = createHttpServer((_request, response) => {
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({ok: true, pid: process.pid}));
    });
    await new Promise<void>((resolvePromise, reject) => {
      spoof.once("error", reject);
      spoof.listen(port, "127.0.0.1", () => {
        spoof.off("error", reject);
        resolvePromise();
      });
    });
    try {
      writeFileSync(pidPath, String(process.pid), "utf8");
      const startRefused = invoke(home, port, "daemon", "start");
      expect(startRefused.exitCode).toBe(2);
      expect(JSON.parse(startRefused.stdout)).toMatchObject({
        ok: false,
        error: "daemon did not become healthy",
      });
      expect(existsSync(pidPath)).toBe(true);

      const spoofedStop = invoke(home, port, "daemon", "stop");
      expect(spoofedStop.exitCode).toBe(2);
      expect(JSON.parse(spoofedStop.stdout)).toMatchObject({
        ok: false,
        stopped: false,
        pid: process.pid,
        error: "pid does not belong to commonsd",
      });
      expect(existsSync(pidPath)).toBe(true);
    } finally {
      rmSync(pidPath, {force: true});
      await new Promise<void>((resolvePromise, reject) =>
        spoof.close((error) => (error ? reject(error) : resolvePromise())),
      );
    }
  }, 15_000);

  it("fails startup cleanly when the configured port cannot be bound", async () => {
    const home = makeTemporaryDirectory();
    const pidPath = join(home, "commonsd.pid");
    writeFileSync(pidPath, "not-a-pid", "utf8");
    const blocker = createServer((socket) => socket.destroy());
    await new Promise<void>((resolvePromise, reject) => {
      blocker.once("error", reject);
      blocker.listen(0, "127.0.0.1", () => {
        blocker.off("error", reject);
        resolvePromise();
      });
    });
    const address = blocker.address();
    if (!address || typeof address === "string") throw new Error("blocker has no TCP address");
    try {
      const failed = invoke(home, address.port, "daemon", "start");
      expect(failed.exitCode).toBe(2);
      expect(JSON.parse(failed.stdout)).toMatchObject({
        ok: false,
        error: "daemon did not become healthy",
        log_tail: expect.arrayContaining([expect.stringContaining("EADDRINUSE")]),
      });
      expect(existsSync(pidPath)).toBe(false);
    } finally {
      await new Promise<void>((resolvePromise, reject) =>
        blocker.close((error) => (error ? reject(error) : resolvePromise())),
      );
    }
  });

  it("streams continuous watch snapshots and exits cleanly on SIGINT", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    invokeJson(home, port, "init");
    invokeJson(home, port, "user", "set", "--name", "Sergio");
    invokeJson(home, port, "agent", "register", "--runtime", "codex", "--name", "watcher");
    const child = spawn(
      process.execPath,
      [commonsCli, "watch", "--interval", "0.05", "--json"],
      {
        cwd: home,
        env: {...process.env, COMMONS_HOME: home, COMMONS_DAEMON_PORT: String(port)},
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    foregroundProcesses.push(child);
    const stdout: string[] = [];
    const stderr: string[] = [];
    child.stdout?.setEncoding("utf8");
    child.stderr?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => stdout.push(chunk));
    child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
    await waitForOutput(
      child,
      () => stdout.join(""),
      (value) => value.split("\u001bc").length - 1 >= 2,
    );
    child.kill("SIGINT");
    const exit = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
      (resolvePromise, reject) => {
        child.once("error", reject);
        child.once("exit", (code, signal) => resolvePromise({code, signal}));
      },
    );
    expect(exit).toEqual({code: 0, signal: null});
    expect(stderr.join("")).toBe("");
    expect(stdout.join("")).toContain('"version": "0.5.0-alpha.0"');
    expect(stdout.join("")).toContain('"ok": true');
  });
});
