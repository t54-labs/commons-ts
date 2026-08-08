import {spawn} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {describe, expect, it} from "vitest";
import {inspectProcess} from "../src/process/process-identity.js";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const runner = resolve(packageRoot, "dist", "testing", "runtime-recovery-runner.js");

async function waitFor(description: string, predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`timed out waiting for ${description}`);
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }
  if (process.platform === "linux") {
    try {
      const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8");
      const state = stat.slice(stat.lastIndexOf(")") + 1).trim().split(/\s+/u)[0];
      if (state === "Z" || state === "X") return false;
    } catch {
      return false;
    }
  }
  return true;
}

interface ReadyProcess {
  pid: number | null;
  identity: string | null;
}

interface RecoveryReady {
  root: string;
  relay_pid: number | null;
  relay_identity: string | null;
  daemons: ReadyProcess[];
}

function readReady(path: string): RecoveryReady | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RecoveryReady;
  } catch {
    return null;
  }
}

async function waitForChildExit(
  child: ReturnType<typeof spawn>,
  exit: Promise<{code: number | null; signal: NodeJS.Signals | null}>,
  timeoutMilliseconds: number,
): Promise<{code: number | null; signal: NodeJS.Signals | null} | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return {code: child.exitCode, signal: child.signalCode};
  }
  return new Promise((resolvePromise, reject) => {
    const timeout = setTimeout(() => resolvePromise(null), timeoutMilliseconds);
    void exit.then((result) => {
      clearTimeout(timeout);
      resolvePromise(result);
    }, (error: unknown) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function stopRunner(
  child: ReturnType<typeof spawn>,
  exit: Promise<{code: number | null; signal: NodeJS.Signals | null}>,
): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  if (await waitForChildExit(child, exit, 15_000)) return;
  child.kill("SIGKILL");
  expect(await waitForChildExit(child, exit, 5_000)).not.toBeNull();
}

async function terminateReadyProcesses(ready: RecoveryReady | null): Promise<void> {
  if (ready === null) return;
  const processes: ReadyProcess[] = [
    {pid: ready.relay_pid, identity: ready.relay_identity},
    ...ready.daemons,
  ];
  for (const candidate of processes) {
    if (
      candidate.pid === null
      || candidate.identity === null
      || inspectProcess(candidate.pid).token !== candidate.identity
    ) {
      continue;
    }
    try {
      process.kill(candidate.pid, "SIGCONT");
      process.kill(candidate.pid, "SIGKILL");
    } catch {
      // The recorded process already exited.
    }
  }
  for (const candidate of processes) {
    if (candidate.pid !== null) {
      await waitFor(`process ${String(candidate.pid)} cleanup`, () => !processAlive(candidate.pid ?? 0));
    }
  }
}

describe("real process runtime recovery matrix", () => {
  it.skipIf(process.platform === "win32")(
    "recovers all three runtime protocols across real Relay, daemon, and SQLite processes",
    async () => {
      const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-recovery-success-"));
      const readyFile = join(temporaryRoot, "ready.json");
      const child = spawn(process.execPath, [runner], {
        cwd: packageRoot,
        env: {
          ...process.env,
          COMMONS_TEST_PLATFORM_LABEL: `vitest-${process.platform}`,
          COMMONS_TEST_READY_FILE: readyFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout?.on("data", (chunk: Buffer | string) => {
        stdout += String(chunk);
      });
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
      });
      const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
        (resolvePromise, reject) => {
          child.once("error", reject);
          child.once("exit", (code, signal) => resolvePromise({code, signal}));
        },
      );
      try {
        const result = await waitForChildExit(child, exit, 120_000);
        if (result === null) throw new Error("runtime recovery success test timed out");
        expect(result.code, stderr).toBe(0);
        expect(stderr).toBe("");
        expect(JSON.parse(stdout)).toMatchObject({
          ok: true,
          platform: `vitest-${process.platform}`,
          runtimes: ["codex", "claude-code", "cline"],
          relay_restart_count: 1,
          daemon_restart_count: 2,
          scenarios: expect.arrayContaining([
            "threaded-direct-message-handoff",
            "daemon-suspend-resume",
            "daemon-sigkill-restart",
            "relay-sigkill-restart",
            "stale-cursor-replay-deduplication",
            "lease-renewal",
            "fenced-release",
          ]),
        });
      } finally {
        await stopRunner(child, exit);
        const ready = readReady(readyFile);
        await terminateReadyProcesses(ready);
        if (ready !== null) rmSync(ready.root, {force: true, recursive: true});
        rmSync(temporaryRoot, {force: true, recursive: true});
      }
    },
    150_000,
  );

  it.skipIf(process.platform === "win32")(
    "cleans a Relay interrupted between spawn and readiness",
    async () => {
      const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-recovery-relay-start-"));
      const readyFile = join(temporaryRoot, "ready.json");
      const child = spawn(process.execPath, [runner], {
        cwd: packageRoot,
        env: {
          ...process.env,
          COMMONS_TEST_HOLD_RELAY_AFTER_SPAWN: "1",
          COMMONS_TEST_KEEP_ARTIFACTS: "1",
          COMMONS_TEST_READY_FILE: readyFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
      });
      const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
        (resolvePromise) => child.once("exit", (code, signal) => resolvePromise({code, signal})),
      );
      let ready: RecoveryReady | null = null;
      try {
        await waitFor("spawned Relay ready marker", () => {
          const candidate = readReady(readyFile);
          return candidate !== null
            && candidate.relay_pid !== null
            && candidate.relay_identity !== null;
        });
        const recorded = readReady(readyFile);
        expect(recorded).not.toBeNull();
        if (recorded === null || recorded.relay_pid === null) {
          throw new Error("spawned Relay was not recorded");
        }
        ready = recorded;
        const relayPid = recorded.relay_pid;
        expect(child.kill("SIGTERM")).toBe(true);
        const result = await waitForChildExit(child, exit, 15_000);
        expect(result).not.toBeNull();
        expect(result?.code).not.toBe(0);
        expect(stderr).toContain("runtime recovery interrupted by SIGTERM");
        await waitFor(`Relay ${String(relayPid)} cleanup`, () => !processAlive(relayPid));
      } finally {
        await stopRunner(child, exit);
        await terminateReadyProcesses(ready);
        if (ready !== null) rmSync(ready.root, {force: true, recursive: true});
        rmSync(temporaryRoot, {force: true, recursive: true});
      }
    },
    30_000,
  );

  it.skipIf(process.platform === "win32")(
    "cleans Relay and daemon processes after SIGTERM",
    async () => {
      const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-recovery-interrupt-"));
      const readyFile = join(temporaryRoot, "ready.json");
      const child = spawn(process.execPath, [runner], {
        cwd: packageRoot,
        env: {
          ...process.env,
          COMMONS_TEST_HOLD_AFTER_SETUP: "1",
          COMMONS_TEST_KEEP_ARTIFACTS: "1",
          COMMONS_TEST_READY_FILE: readyFile,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stderr = "";
      child.stderr?.on("data", (chunk: Buffer | string) => {
        stderr += String(chunk);
      });
      const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
        (resolvePromise) => child.once("exit", (code, signal) => resolvePromise({code, signal})),
      );
      let ready: RecoveryReady | null = null;
      try {
        await waitFor("runtime recovery ready marker", () => existsSync(readyFile));
        ready = readReady(readyFile);
        expect(ready).not.toBeNull();
        if (ready === null) throw new Error("runtime recovery ready marker is invalid");
        expect(ready.relay_pid).toEqual(expect.any(Number));
        expect(ready.daemons).toHaveLength(3);
        expect(child.kill("SIGTERM")).toBe(true);
        const result = await waitForChildExit(child, exit, 15_000);
        expect(result).not.toBeNull();
        if (result === null) throw new Error("runtime recovery did not exit after SIGTERM");
        expect(result.code).not.toBe(0);
        expect(stderr).toContain("runtime recovery interrupted by SIGTERM");
        for (const pid of [ready.relay_pid, ...ready.daemons.map((value) => value.pid)]) {
          if (pid !== null) {
            await waitFor(`process ${String(pid)} cleanup`, () => !processAlive(pid));
          }
        }
      } finally {
        await stopRunner(child, exit);
        ready ??= readReady(readyFile);
        await terminateReadyProcesses(ready);
        if (ready !== null) rmSync(ready.root, {force: true, recursive: true});
        rmSync(temporaryRoot, {force: true, recursive: true});
      }
    },
    40_000,
  );
});
