import assert from "node:assert/strict";
import {spawn, spawnSync} from "node:child_process";
import {existsSync, readFileSync} from "node:fs";
import {dirname} from "node:path";
import {inspectProcess} from "../process/process-identity.js";
import {drainProcessGroup} from "./authenticated-host-support.js";

interface ReadyProcess {
  pid: number | null;
  identity: string | null;
}

interface RecoveryReady {
  relay_pid: number | null;
  relay_identity: string | null;
  daemons: ReadyProcess[];
}

export interface RecoveryRunOptions {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  onProcessGroupDrained?: () => void;
  processGroup?: boolean;
  recoveryReadyFile: string;
  redactFailureOutput?: boolean;
  timeout: number;
}

export function isolatedEnvironment(): NodeJS.ProcessEnv {
  const allowed = new Set([
    "CI",
    "COLORTERM",
    "FORCE_COLOR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "NO_COLOR",
    "SHELL",
    "TERM",
    "TMP",
    "TMPDIR",
    "TZ",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => allowed.has(key) || key.startsWith("LC_")),
  );
}

export function minimalPath(...prefixes: string[]): string {
  return [...prefixes, dirname(process.execPath), "/usr/bin", "/bin"]
    .filter(Boolean)
    .join(":");
}

export function run(
  executable: string,
  argv: readonly string[],
  options: {cwd: string; environment: NodeJS.ProcessEnv; timeout?: number},
): string {
  const result = spawnSync(executable, argv, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.environment,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeout ?? 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${executable} ${argv.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout;
}

function sameProcess(pid: number | null, identity: string | null): boolean {
  return pid !== null && identity !== null && inspectProcess(pid).token === identity;
}

async function waitForExit(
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

async function terminateRecordedProcesses(recoveryReadyFile: string): Promise<void> {
  if (!existsSync(recoveryReadyFile)) return;
  let ready: RecoveryReady;
  try {
    ready = JSON.parse(readFileSync(recoveryReadyFile, "utf8")) as RecoveryReady;
  } catch {
    return;
  }
  const processes: ReadyProcess[] = [
    {pid: ready.relay_pid, identity: ready.relay_identity},
    ...(Array.isArray(ready.daemons) ? ready.daemons : []),
  ];
  for (const candidate of processes) {
    if (!sameProcess(candidate.pid, candidate.identity)) continue;
    try {
      process.kill(candidate.pid ?? 0, "SIGCONT");
      process.kill(candidate.pid ?? 0, "SIGKILL");
    } catch {
      // The exact recorded process exited between identity validation and signaling.
    }
  }
  const deadline = Date.now() + 5_000;
  while (
    Date.now() < deadline
    && processes.some((candidate) => sameProcess(candidate.pid, candidate.identity))
  ) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  assert.equal(
    processes.some((candidate) => sameProcess(candidate.pid, candidate.identity)),
    false,
    "recorded runtime recovery processes did not exit",
  );
}

export async function runRecovery(
  executable: string,
  argv: readonly string[],
  options: RecoveryRunOptions,
): Promise<string> {
  const child = spawn(executable, argv, {
    cwd: options.cwd,
    detached: options.processGroup === true && process.platform !== "win32",
    env: options.environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const maximumOutputBytes = 8 * 1_048_576;
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let outputOverflow = false;
  const append = (current: string, chunk: Buffer | string, bytes: number): [string, number] => {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = maximumOutputBytes - bytes;
    const retained = remaining > 0 ? value.subarray(0, remaining).toString("utf8") : "";
    const nextBytes = bytes + value.length;
    if (nextBytes > maximumOutputBytes) outputOverflow = true;
    return [`${current}${retained}`, nextBytes];
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    [stdout, stdoutBytes] = append(stdout, chunk, stdoutBytes);
    if (outputOverflow) signalChild("SIGTERM");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    [stderr, stderrBytes] = append(stderr, chunk, stderrBytes);
    if (outputOverflow) signalChild("SIGTERM");
  });
  const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
    (resolvePromise, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolvePromise({code, signal}));
    },
  );
  const signalChild = (signal: NodeJS.Signals): void => {
    try {
      if (options.processGroup === true && process.platform !== "win32" && child.pid !== undefined) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      // The exact child process group exited between observation and signaling.
    }
  };
  let resolveInterruption: ((signal: NodeJS.Signals) => void) | null = null;
  const interruption = new Promise<NodeJS.Signals>((resolvePromise) => {
    resolveInterruption = resolvePromise;
  });
  let interruptionCount = 0;
  const requestInterruption = (signal: NodeJS.Signals): void => {
    interruptionCount += 1;
    if (interruptionCount === 1) resolveInterruption?.(signal);
    else signalChild("SIGKILL");
  };
  const interrupt = (): void => requestInterruption("SIGINT");
  const terminate = (): void => requestInterruption("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const drainChildGroup = async (): Promise<void> => {
    if (options.processGroup === true && child.pid !== undefined) {
      await drainProcessGroup(child.pid);
      options.onProcessGroupDrained?.();
    }
  };
  const cleanupFailedChildren = async (): Promise<void> => {
    const errors: unknown[] = [];
    try {
      await terminateRecordedProcesses(options.recoveryReadyFile);
    } catch (error: unknown) {
      errors.push(error);
    }
    try {
      await drainChildGroup();
    } catch (error: unknown) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "exact-package child cleanup failed");
  };
  try {
    const first = await Promise.race([
      waitForExit(child, exit, options.timeout).then((result) => ({kind: "exit" as const, result})),
      interruption.then((signal) => ({kind: "interrupted" as const, signal})),
    ]);
    let result = first.kind === "exit" ? first.result : null;
    if (first.kind === "interrupted") {
      signalChild(first.signal);
      result = await waitForExit(child, exit, 40_000);
      if (result === null) {
        signalChild("SIGKILL");
        result = await waitForExit(child, exit, 5_000);
      }
      await cleanupFailedChildren();
      throw new Error(`exact-package runner interrupted by ${first.signal}`);
    }
    if (outputOverflow) {
      signalChild("SIGTERM");
      result = await waitForExit(child, exit, 5_000);
      if (result === null) signalChild("SIGKILL");
      await cleanupFailedChildren();
      throw new Error("exact-package child output exceeded the 8 MiB limit");
    }
    if (result === null) {
      signalChild("SIGTERM");
      result = await waitForExit(child, exit, 40_000);
      if (result === null) {
        signalChild("SIGKILL");
        result = await waitForExit(child, exit, 5_000);
      }
      await cleanupFailedChildren();
      throw new Error(
        options.redactFailureOutput === true
          ? `authenticated host timed out after ${String(options.timeout)}ms`
          : `runtime recovery timed out after ${String(options.timeout)}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    if (result.code !== 0) {
      await cleanupFailedChildren();
    } else {
      await drainChildGroup();
    }
    if (interruptionCount > 0) {
      throw new Error("exact-package runner was interrupted during child cleanup");
    }
    if (result.code !== 0) {
      const diagnostic = stderr.trim().slice(0, 4_096);
      throw new Error(
        options.redactFailureOutput === true
          ? `authenticated host exact-package child failed${diagnostic ? `: ${diagnostic}` : ""}`
          : `${executable} ${argv.join(" ")} failed\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    return stdout;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}
