import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

interface Runtime {
  label: "python" | "typescript";
  command: string;
  prefix: string[];
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-daemon-compatibility-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runtime(label: Runtime["label"]): Runtime {
  if (label === "python") {
    if (!pythonCli) throw new Error("COMMONS_PYTHON_CLI is required");
    return {label, command: pythonCli, prefix: []};
  }
  return {label, command: process.execPath, prefix: [typescriptCli]};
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

function invokeJson<T = Record<string, unknown>>(
  runtimeValue: Runtime,
  home: string,
  port: number,
  ...argv: string[]
): T {
  const result = spawnSync(runtimeValue.command, [...runtimeValue.prefix, ...argv, "--json"], {
    cwd: home,
    encoding: "utf8",
    env: {
      ...process.env,
      COMMONS_HOME: home,
      COMMONS_DAEMON_PORT: String(port),
      COMMONS_DAEMON_START_TIMEOUT: "3",
      HTTP_PROXY: "http://127.0.0.1:1",
      HTTPS_PROXY: "http://127.0.0.1:1",
      NO_PROXY: "",
    },
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(
      `${runtimeValue.label} CLI failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`,
    );
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as T;
}

async function waitForStopped(port: number): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try {
      await fetch(`http://127.0.0.1:${String(port)}/health`, {signal: AbortSignal.timeout(50)});
    } catch {
      return;
    }
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error("daemon did not stop");
}

afterEach(async () => {
  for (const directory of temporaryDirectories.splice(0)) {
    const pidPath = join(directory, "commonsd.pid");
    if (existsSync(pidPath)) {
      const pid = Number(readFileSync(pidPath, "utf8").trim());
      if (Number.isSafeInteger(pid) && pid > 1) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // The daemon already stopped.
        }
      }
    }
    rmSync(directory, {force: true, recursive: true});
  }
});

const matrixDescribe = pythonCli ? describe : describe.skip;

matrixDescribe("Python 0.4 and TypeScript daemon interoperability", () => {
  it("allows either CLI to supervise the other runtime's daemon", async () => {
    for (const daemonRuntime of [runtime("python"), runtime("typescript")]) {
      const controllerRuntime =
        daemonRuntime.label === "python" ? runtime("typescript") : runtime("python");
      const home = makeTemporaryDirectory();
      const port = await reservePort();
      const started = invokeJson<Record<string, unknown>>(
        daemonRuntime,
        home,
        port,
        "daemon",
        "start",
      );
      expect(started).toMatchObject({ok: true, pid: expect.any(Number)});
      expect(invokeJson(controllerRuntime, home, port, "daemon", "status")).toMatchObject({
        pid: started["pid"],
        pid_alive: true,
        http_healthy: true,
      });
      expect(invokeJson(controllerRuntime, home, port, "up")).toMatchObject({
        ok: true,
        daemon: {already_running: true, pid: started["pid"]},
      });
      const runtimeLogs = invokeJson<Record<string, unknown>>(
        daemonRuntime,
        home,
        port,
        "daemon",
        "logs",
        "--lines",
        "20",
      );
      const controllerLogs = invokeJson<Record<string, unknown>>(
        controllerRuntime,
        home,
        port,
        "daemon",
        "logs",
        "--lines",
        "20",
      );
      expect(controllerLogs).toEqual(runtimeLogs);
      expect(runtimeLogs).toMatchObject({
        ok: true,
        path: join(home, "logs", "commonsd.log"),
        lines: expect.any(Array),
      });
      expect(invokeJson(controllerRuntime, home, port, "daemon", "stop")).toMatchObject({
        ok: true,
        stopped: true,
        pid: started["pid"],
      });
      await waitForStopped(port);
      expect(existsSync(join(home, "commonsd.pid"))).toBe(false);
    }
  }, 30_000);
});
