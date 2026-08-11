import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import Database from "better-sqlite3";
import {
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import {createServer as createHttpServer} from "node:http";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {inspectProcess} from "../src/process/process-identity.js";

interface Invocation {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");
const commonsDaemon = join(packageRoot, "dist", "cli", "commonsd.js");
const packageVersion = String(
  (JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {version: unknown})
    .version,
);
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
  const exited = new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
  child.kill("SIGTERM");
  let timer: NodeJS.Timeout | null = null;
  const stopped = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(false), 2_000);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
  if (stopped) return;
  child.kill("SIGKILL");
  timer = null;
  const killed = await Promise.race([
    exited.then(() => true),
    new Promise<boolean>((resolvePromise) => {
      timer = setTimeout(() => resolvePromise(false), 2_000);
    }),
  ]).finally(() => {
    if (timer !== null) clearTimeout(timer);
  });
  if (!killed) throw new Error(`child ${String(child.pid)} did not exit after SIGKILL`);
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
    const ready = await fetch(`${url}/ready`);
    expect(ready.status).toBe(200);
    expect((await ready.json()) as Record<string, unknown>).toEqual({
      ok: true,
      pid: child.pid,
      ready: true,
      subscriptions: {configured: 0, running: 0, reconnecting: 0, degraded: 0},
      runtime_wake: {
        configured: 0,
        automatic: 0,
        running: 0,
        waiting_next_turn: 0,
        activating: 0,
        degraded: 0,
      },
    });
    const publicSubscriptions = await fetch(`${url}/subscriptions`);
    expect(publicSubscriptions.status).toBe(401);
    expect((await publicSubscriptions.json()) as Record<string, unknown>).toEqual({
      error: "unauthorized",
    });
    const wrongToken = await fetch(`${url}/subscriptions`, {
      headers: {Authorization: "Bearer definitely-not-the-daemon-token"},
    });
    expect(wrongToken.status).toBe(401);
    const daemonTokenPath = join(home, "commonsd.token");
    const daemonToken = readFileSync(daemonTokenPath, "utf8").trim();
    expect(daemonToken).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(statSync(daemonTokenPath).mode & 0o777).toBe(0o600);
    const privateSubscriptions = await fetch(`${url}/subscriptions`, {
      headers: {Authorization: `Bearer ${daemonToken}`},
    });
    expect(privateSubscriptions.status).toBe(200);
    expect((await privateSubscriptions.json()) as Record<string, unknown>).toMatchObject({
      enabled: true,
      ready: true,
      configured: 0,
      registry_schema_version: 1,
      registry_supported_schema_version: 1,
      registry_error_code: null,
      workers: [],
      runtime_wake: {
        enabled: true,
        ready: true,
        configured: 0,
        automatic: 0,
        workers: [],
      },
    });
    expect((await (await fetch(`${url}/status`)).json()) as Record<string, unknown>).toMatchObject({
      version: "0.5.0-alpha.3",
      agents: [],
    });
    expect((await (await fetch(`${url}/events`)).json()) as Record<string, unknown>).toEqual({
      events: [],
    });
    expect(readFileSync(join(home, "commonsd.pid"), "utf8")).toBe(String(child.pid));
    const daemonIdentityPath = join(home, "commonsd.pid.identity");
    expect(JSON.parse(readFileSync(daemonIdentityPath, "utf8"))).toMatchObject({
      version: 2,
      pid: child.pid,
      process_token: expect.stringMatching(/^[0-9a-f]{64}$/u),
      package_version: packageVersion,
      created_at: expect.any(String),
    });
    expect(statSync(daemonIdentityPath).mode & 0o777).toBe(0o600);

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
    expect(existsSync(daemonIdentityPath)).toBe(false);
    expect(existsSync(daemonTokenPath)).toBe(false);
  });

  it("reports a broken subscription registry as not ready", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const started = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
    expect(started).toMatchObject({ok: true, pid: expect.any(Number)});
    await waitForHealth(url, true);

    const database = new Database(join(home, "state", "remote-subscriptions.db"));
    database.exec("DROP TABLE subscription_targets");
    database.close();
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const response = await fetch(`${url}/ready`);
      if (response.status === 503) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    }
    const ready = await fetch(`${url}/ready`);
    expect(ready.status).toBe(503);
    expect((await ready.json()) as Record<string, unknown>).toEqual({
      ok: false,
      pid: started["pid"],
      ready: false,
      reason: "subscription_registry_unavailable",
      subscriptions: {configured: 0, running: 0, reconnecting: 0, degraded: 0},
      runtime_wake: {
        configured: 0,
        automatic: 0,
        running: 0,
        waiting_next_turn: 0,
        activating: 0,
        degraded: 0,
      },
    });

    const status = invoke(home, port, "remote", "subscribe", "status");
    expect(status.exitCode).toBe(2);
    expect(JSON.parse(status.stdout) as Record<string, unknown>).toMatchObject({
      ok: false,
      ready: false,
      subscriptions: {
        registry_error_code: "sqlite_error",
      },
    });
    expect(invokeJson(home, port, "daemon", "stop")).toMatchObject({
      ok: true,
      stopped: true,
    });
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
    const unauthenticatedIdentity = await fetch(`${url}/control/identity`);
    expect(unauthenticatedIdentity.status).toBe(401);
    const controlToken = readFileSync(join(home, "commonsd.token"), "utf8").trim();
    const authenticatedIdentity = await fetch(`${url}/control/identity`, {
      headers: {Authorization: `Bearer ${controlToken}`},
    });
    expect(authenticatedIdentity.status).toBe(200);
    await expect(authenticatedIdentity.json()).resolves.toMatchObject({
      ok: true,
      pid: started["pid"],
      package_version: packageVersion,
    });
    const reused = invokeJson<Record<string, unknown>>(home, port, "up");
    expect(reused).toMatchObject({
      ok: true,
      daemon: {already_running: true, pid: started["pid"], http_healthy: true},
      status: {version: "0.5.0-alpha.3"},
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

  it.runIf(process.platform !== "win32")(
    "rejects linked daemon logs without writing their targets",
    async () => {
      for (const kind of ["symlink", "hardlink"] as const) {
        const home = makeTemporaryDirectory();
        const port = await reservePort();
        invokeJson(home, port, "init");
        const target = join(home, `${kind}-target.log`);
        const log = join(home, "logs", "commonsd.log");
        writeFileSync(target, `${kind}-sentinel\n`, {mode: 0o600});
        if (kind === "symlink") symlinkSync(target, log);
        else linkSync(target, log);

        const failed = invoke(home, port, "daemon", "start");
        expect(failed.exitCode).not.toBe(0);
        expect(JSON.parse(failed.stdout)).toMatchObject({
          error_code: "unsafe_daemon_log",
        });
        expect(readFileSync(target, "utf8")).toBe(`${kind}-sentinel\n`);
        expect(existsSync(join(home, "commonsd.pid"))).toBe(false);
      }
    },
    15_000,
  );

  it("refuses a forged marker that points at a harmless live process", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    invokeJson(home, port, "init");
    const harmless = spawn(
      process.execPath,
      ["-e", "setInterval(() => undefined, 1000)"],
      {cwd: home, stdio: "ignore"},
    );
    foregroundProcesses.push(harmless);
    if (!harmless.pid) throw new Error("harmless process has no pid");
    let processToken: string | null = null;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      processToken = inspectProcess(harmless.pid).token;
      if (processToken !== null) break;
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
    }
    if (processToken === null) throw new Error("harmless process identity is unavailable");
    writeFileSync(join(home, "commonsd.pid"), String(harmless.pid), {mode: 0o600});
    writeFileSync(
      join(home, "commonsd.pid.identity"),
      `${JSON.stringify({
        version: 2,
        pid: harmless.pid,
        process_token: processToken,
        package_version: packageVersion,
        created_at: new Date().toISOString(),
      })}\n`,
      {mode: 0o600},
    );

    const refused = invoke(home, port, "daemon", "stop");
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      stopped: false,
      pid: harmless.pid,
      error: "pid does not belong to commonsd",
    });
    expect(inspectProcess(harmless.pid).alive).toBe(true);
  }, 15_000);

  it("replaces a healthy trusted daemon whose marker predates release identity", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const started = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
    const previousPid = Number(started["pid"]);
    await waitForHealth(url, true);
    const markerPath = join(home, "commonsd.pid.identity");
    const currentMarker = JSON.parse(readFileSync(markerPath, "utf8")) as {
      pid: number;
      process_token: string;
      created_at: string;
    };
    writeFileSync(
      markerPath,
      `${JSON.stringify({
        version: 1,
        pid: currentMarker.pid,
        process_token: currentMarker.process_token,
        created_at: currentMarker.created_at,
      })}\n`,
      {mode: 0o600},
    );

    const replacement = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
    expect(replacement).toMatchObject({
      ok: true,
      pid: expect.any(Number),
      replaced_daemon: {
        pid: previousPid,
        from_package_version: null,
        to_package_version: packageVersion,
      },
    });
    expect(Number(replacement["pid"])).not.toBe(previousPid);
    await waitForHealth(url, true);
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toMatchObject({
      version: 2,
      pid: replacement["pid"],
      package_version: packageVersion,
    });
    expect(invokeJson(home, port, "daemon", "stop")).toMatchObject({
      ok: true,
      stopped: true,
      pid: replacement["pid"],
    });
  }, 20_000);

  it("replaces a healthy markerless TypeScript daemon instead of reusing unknown code", async () => {
    const home = makeTemporaryDirectory();
    const port = await reservePort();
    const url = `http://127.0.0.1:${String(port)}`;
    const started = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
    const previousPid = Number(started["pid"]);
    await waitForHealth(url, true);
    const markerPath = join(home, "commonsd.pid.identity");
    rmSync(markerPath);

    const replacement = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
    expect(replacement).toMatchObject({
      ok: true,
      pid: expect.any(Number),
      replaced_daemon: {
        pid: previousPid,
        from_package_version: null,
        to_package_version: packageVersion,
      },
    });
    expect(Number(replacement["pid"])).not.toBe(previousPid);
    expect(JSON.parse(readFileSync(markerPath, "utf8"))).toMatchObject({
      version: 2,
      pid: replacement["pid"],
      package_version: packageVersion,
    });
    expect(invokeJson(home, port, "daemon", "stop")).toMatchObject({
      ok: true,
      stopped: true,
      pid: replacement["pid"],
    });
  }, 20_000);

  it.skipIf(process.platform === "win32")(
    "stops an unresponsive daemon by its exact process marker",
    async () => {
      const home = makeTemporaryDirectory();
      const port = await reservePort();
      const url = `http://127.0.0.1:${String(port)}`;
      const started = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
      const pid = Number(started["pid"]);
      expect(pid).toEqual(expect.any(Number));
      await waitForHealth(url, true);

      process.kill(pid, "SIGSTOP");
      for (let attempt = 0; attempt < 100; attempt += 1) {
        if (inspectProcess(pid).state?.startsWith("T")) break;
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
      }
      expect(inspectProcess(pid).state).toMatch(/^T/u);

      expect(invokeJson(home, port, "daemon", "stop")).toMatchObject({
        ok: true,
        stopped: true,
        pid,
        killed: true,
      });
      expect(existsSync(join(home, "commonsd.pid"))).toBe(false);
      expect(existsSync(join(home, "commonsd.pid.identity"))).toBe(false);
    },
    15_000,
  );

  it.skipIf(process.platform === "win32")(
    "recovers a stale TypeScript marker around a markerless legacy daemon",
    async () => {
      const home = makeTemporaryDirectory();
      const port = await reservePort();
      const url = `http://127.0.0.1:${String(port)}`;
      const started = invokeJson<Record<string, unknown>>(home, port, "daemon", "start");
      const typescriptPid = Number(started["pid"]);
      expect(typescriptPid).toEqual(expect.any(Number));
      await waitForHealth(url, true);
      const markerPath = join(home, "commonsd.pid.identity");
      expect(existsSync(markerPath)).toBe(true);

      process.kill(typescriptPid, "SIGKILL");
      await waitForHealth(url, false);

      const legacyScript = [
        "const fs=require('node:fs');",
        "const http=require('node:http');",
        "const path=require('node:path');",
        "const home=process.env.COMMONS_HOME;",
        "const port=Number(process.env.COMMONS_DAEMON_PORT);",
        "fs.writeFileSync(path.join(home,'commonsd.pid'),String(process.pid),{mode:0o600});",
        "const server=http.createServer((request,response)=>{",
        "if(request.url==='/health'){response.writeHead(200,{'Content-Type':'application/json'});",
        "response.end(JSON.stringify({ok:true}));return;}",
        "response.writeHead(404);response.end();});",
        "server.listen(port,'127.0.0.1',()=>process.stdout.write('legacy-ready\\n'));",
        "process.once('SIGTERM',()=>server.close(()=>process.exit(0)));",
      ].join("");
      const legacy = spawn(process.execPath, ["-e", legacyScript, "commons.daemon"], {
        cwd: home,
        env: {...process.env, COMMONS_HOME: home, COMMONS_DAEMON_PORT: String(port)},
        stdio: ["ignore", "pipe", "pipe"],
      });
      foregroundProcesses.push(legacy);
      const stdout: string[] = [];
      legacy.stdout?.setEncoding("utf8");
      legacy.stdout?.on("data", (chunk: string) => stdout.push(chunk));
      await waitForOutput(legacy, () => stdout.join(""), (value) => value.includes("legacy-ready"));
      await waitForHealth(url, true);
      expect(existsSync(markerPath)).toBe(true);

      expect(invokeJson(home, port, "daemon", "start")).toMatchObject({
        ok: true,
        already_running: true,
        pid: legacy.pid,
      });
      expect(existsSync(markerPath)).toBe(false);
      expect(invokeJson(home, port, "daemon", "stop")).toMatchObject({
        ok: true,
        stopped: true,
        pid: legacy.pid,
      });
      expect(existsSync(join(home, "commonsd.pid"))).toBe(false);
    },
    20_000,
  );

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

  it("refuses a markerless PID reused by another Commons home", async () => {
    const firstHome = makeTemporaryDirectory();
    const secondHome = makeTemporaryDirectory();
    const port = await reservePort();
    const started = invokeJson<Record<string, unknown>>(secondHome, port, "daemon", "start");
    const pid = Number(started["pid"]);
    expect(pid).toEqual(expect.any(Number));
    await waitForHealth(`http://127.0.0.1:${String(port)}`, true);

    invokeJson(firstHome, await reservePort(), "init");
    const stalePid = join(firstHome, "commonsd.pid");
    writeFileSync(stalePid, String(pid), {encoding: "utf8", mode: 0o600});
    utimesSync(stalePid, new Date(0), new Date(0));
    const refused = invoke(firstHome, port, "daemon", "stop");
    expect(refused.exitCode).toBe(2);
    expect(JSON.parse(refused.stdout)).toMatchObject({
      ok: false,
      stopped: false,
      pid,
      error: "pid does not belong to commonsd",
    });
    await waitForHealth(`http://127.0.0.1:${String(port)}`, true);
    expect(invokeJson(secondHome, port, "daemon", "stop")).toMatchObject({
      ok: true,
      stopped: true,
      pid,
    });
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
    expect(stdout.join("")).toContain('"version": "0.5.0-alpha.3"');
    expect(stdout.join("")).toContain('"ok": true');
  });
});
