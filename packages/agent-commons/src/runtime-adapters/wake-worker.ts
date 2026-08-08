import {spawn, spawnSync} from "node:child_process";
import type {ChildProcessWithoutNullStreams} from "node:child_process";
import type {RuntimeWakeInvocation} from "./wake.js";
import {
  runtimeWakeOutputIsValid,
  type RuntimeWakeWorkerInput,
  type RuntimeWakeWorkerOutput,
  type RuntimeWakeWorkerResult,
  type RuntimeWakeWorkerResultReason,
  type RuntimeWakeWorkerStartMessage,
} from "./wake-worker-protocol.js";

const inertTimeoutMs = 30_000;

let child: ChildProcessWithoutNullStreams | null = null;
let startMessage: RuntimeWakeWorkerStartMessage | null = null;
let terminationReason: Exclude<RuntimeWakeWorkerResultReason, "completed" | "spawn_error"> | null = null;
let terminationTimer: NodeJS.Timeout | null = null;
let timeoutTimer: NodeJS.Timeout | null = null;
let settled = false;
let stdoutBytes = 0;
let stderrBytes = 0;
let retainedStdoutBytes = 0;
const stdoutChunks: Buffer[] = [];

function send(message: RuntimeWakeWorkerOutput): void {
  if (typeof process.send === "function" && process.connected) process.send(message);
}

function clearTimers(): void {
  if (terminationTimer !== null) clearTimeout(terminationTimer);
  if (timeoutTimer !== null) clearTimeout(timeoutTimer);
  terminationTimer = null;
  timeoutTimer = null;
}

function finish(result: RuntimeWakeWorkerResult): void {
  if (settled) return;
  settled = true;
  clearTimers();
  send({type: "result", result});
  if (process.connected) process.disconnect();
  setTimeout(() => process.exit(0), 10).unref();
}

function outputResult(
  reason: RuntimeWakeWorkerResultReason,
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): RuntimeWakeWorkerResult {
  const invocation = startMessage?.invocation;
  const stdout = Buffer.concat(stdoutChunks).toString("utf8");
  return {
    reason,
    exit_code: exitCode,
    signal,
    stdout_bytes: stdoutBytes,
    stderr_bytes: stderrBytes,
    stdout_truncated: invocation !== undefined && stdoutBytes > retainedStdoutBytes,
    stderr_truncated: startMessage !== null && stderrBytes > 0,
    output_valid: reason === "completed" && exitCode === 0 && invocation !== undefined
      ? runtimeWakeOutputIsValid(invocation.runtime, stdout)
      : false,
  };
}

function signalProcessGroup(signal: NodeJS.Signals): void {
  if (process.platform === "win32") {
    if (child?.pid !== undefined) {
      spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
        stdio: "ignore",
        timeout: 5_000,
      });
    }
    return;
  }
  try {
    process.kill(-process.pid, signal);
  } catch {
    child?.kill(signal);
  }
}

function forceTermination(): void {
  if (settled) return;
  const reason = terminationReason ?? "cancelled";
  finish(outputResult(reason, null, "SIGKILL"));
  if (process.platform === "win32") {
    signalProcessGroup("SIGKILL");
    process.exit(137);
  }
  setImmediate(() => signalProcessGroup("SIGKILL"));
}

function beginTermination(
  reason: Exclude<RuntimeWakeWorkerResultReason, "completed" | "spawn_error">,
): void {
  if (settled) return;
  terminationReason ??= reason;
  if (child === null) {
    finish(outputResult(terminationReason, null, null));
    return;
  }
  if (terminationTimer !== null) return;
  signalProcessGroup("SIGTERM");
  const grace = startMessage?.termination_grace_ms ?? 5_000;
  terminationTimer = setTimeout(forceTermination, grace);
  terminationTimer.unref();
}

function retainStdout(chunk: Buffer): void {
  const limit = startMessage?.max_output_bytes ?? 0;
  const remaining = Math.max(0, limit - retainedStdoutBytes);
  if (remaining > 0) {
    const retained = chunk.subarray(0, remaining);
    stdoutChunks.push(retained);
    retainedStdoutBytes += retained.byteLength;
  }
  if (stdoutBytes + stderrBytes > limit) beginTermination("output_limit");
}

function launch(invocation: RuntimeWakeInvocation): void {
  if (settled || child !== null || startMessage === null) return;
  try {
    child = spawn(invocation.executable, invocation.argv, {
      cwd: invocation.cwd,
      detached: false,
      env: process.env,
      shell: false,
      stdio: ["pipe", "pipe", "pipe"],
    });
  } catch {
    finish(outputResult("spawn_error", null, null));
    return;
  }
  if (child.pid === undefined) {
    finish(outputResult("spawn_error", null, null));
    return;
  }
  send({type: "started", child_pid: child.pid});
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBytes += chunk.byteLength;
    retainStdout(chunk);
  });
  child.stderr.on("data", (chunk: Buffer) => {
    stderrBytes += chunk.byteLength;
    if (stdoutBytes + stderrBytes > startMessage!.max_output_bytes) {
      beginTermination("output_limit");
    }
  });
  child.stdin.on("error", () => undefined);
  child.stdin.end(invocation.stdin);
  child.once("error", () => {
    finish(outputResult(terminationReason ?? "spawn_error", null, null));
  });
  child.once("close", (code, signal) => {
    finish(outputResult(terminationReason ?? "completed", code, signal));
  });
  timeoutTimer = setTimeout(() => beginTermination("timed_out"), invocation.timeout_ms);
  timeoutTimer.unref();
}

function handleMessage(message: RuntimeWakeWorkerInput): void {
  if (message.type === "cancel") {
    beginTermination("cancelled");
    return;
  }
  if (startMessage !== null || settled) {
    beginTermination("cancelled");
    return;
  }
  startMessage = message;
  launch(message.invocation);
}

process.on("message", (message: RuntimeWakeWorkerInput) => handleMessage(message));
process.on("disconnect", () => beginTermination("cancelled"));
process.on("SIGINT", () => beginTermination("cancelled"));
process.on("SIGTERM", () => beginTermination(terminationReason ?? "cancelled"));

const inertTimer = setTimeout(() => beginTermination("cancelled"), inertTimeoutMs);
inertTimer.unref();
send({type: "ready"});
