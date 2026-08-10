import {fork, spawnSync} from "node:child_process";
import type {ChildProcess} from "node:child_process";
import {existsSync} from "node:fs";
import {fileURLToPath} from "node:url";
import {dirname, resolve} from "node:path";
import {CommonsError} from "../contracts/index.js";
import type {
  RuntimeWakeClaim,
  RuntimeWakeScope,
  RuntimeWakeSessionLock,
  RuntimeWakeStore,
  RuntimeWakeTarget,
} from "../storage/index.js";
import {createRuntimeWakeInvocation} from "./wake.js";
import type {RuntimeWakeInvocation, RuntimeWakeInvocationInput} from "./wake.js";
import {
  DEFAULT_RUNTIME_WAKE_OUTPUT_LIMIT_BYTES,
  DEFAULT_RUNTIME_WAKE_TERMINATION_GRACE_MS,
  isRuntimeWakeWorkerOutput,
  type RuntimeWakeWorkerOutput,
  type RuntimeWakeWorkerResult,
} from "./wake-worker-protocol.js";

const defaultReadyTimeoutMs = 5_000;
const defaultMaintenanceIntervalMs = 5_000;
const defaultRetryAfterSeconds = 5;
const defaultMaxAttempts = 5;
const minimumSessionLockTtlSeconds = 30;
const maximumSessionLockTtlSeconds = 3_600;
const runtimeEnvironmentAllowlist = new Set([
  "ALL_PROXY",
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_BASE_URL",
  "APPDATA",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "CLINE_API_KEY",
  "CLINE_DATA_DIR",
  "CLINE_DIR",
  "CLINE_PROVIDER_SETTINGS_PATH",
  "CODEX_HOME",
  "COMSPEC",
  "COMMONS_AGENT_RUNTIME",
  "COMMONS_BIN",
  "COMMONS_CONFIG",
  "COMMONS_HOME",
  "COMMONS_RELAY_TOKEN",
  "COMMONS_USER_NAME",
  "HOMEDRIVE",
  "HOMEPATH",
  "HOME",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "LANG",
  "LANGUAGE",
  "LOCALAPPDATA",
  "LOGNAME",
  "NODE_EXTRA_CA_CERTS",
  "NO_PROXY",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "PATH",
  "PATHEXT",
  "SHELL",
  "SSL_CERT_DIR",
  "SSL_CERT_FILE",
  "SystemRoot",
  "TEMP",
  "TMP",
  "TMPDIR",
  "TZ",
  "USER",
  "USERPROFILE",
  "WINDIR",
  "XDG_CACHE_HOME",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_STATE_HOME",
  "all_proxy",
  "http_proxy",
  "https_proxy",
  "no_proxy",
]);
const forbiddenRuntimeEnvironmentKeys = new Set([
  "BASH_ENV",
  "CDPATH",
  "ENV",
  "GLOBIGNORE",
  "LD_LIBRARY_PATH",
  "LD_PRELOAD",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PERL5OPT",
  "PYTHONHOME",
  "PYTHONPATH",
  "RUBYOPT",
  "SHELLOPTS",
]);

export type RuntimeWakeDeliveryOutcome =
  | "idle"
  | "next_turn"
  | "delivered"
  | "retry_scheduled"
  | "failed"
  | "cleared"
  | "claim_lost"
  | "termination_failed";

export interface RuntimeWakeDeliveryResult {
  outcome: RuntimeWakeDeliveryOutcome;
  claim_id: string | null;
  target_generation: number | null;
  notification_count: number;
  error_code: string | null;
  cleanup_error_code: string | null;
  worker: RuntimeWakeWorkerResult | null;
}

export interface DeliverPendingRuntimeWakeOptions {
  store: RuntimeWakeStore;
  scope: RuntimeWakeScope;
  signal?: AbortSignal;
  environment?: NodeJS.ProcessEnv;
  allowedEnvironmentKeys?: readonly string[];
  maxAttempts?: number;
  retryAfterSeconds?: number;
  maintenanceIntervalMs?: number;
  maxOutputBytes?: number;
  terminationGraceMs?: number;
  workerHardStopTimeoutMs?: number;
  workerReadyTimeoutMs?: number;
  workerPath?: string;
  invocationFactory?: (input: RuntimeWakeInvocationInput) => RuntimeWakeInvocation;
  processGroupKiller?: (child: ChildProcess, signal: NodeJS.Signals) => void;
}

interface WakeWorkerController {
  pid: number;
  ready: Promise<void>;
  result: Promise<RuntimeWakeWorkerResult>;
  closed: Promise<void>;
  start(invocation: RuntimeWakeInvocation): void;
  cancel(): void;
  forceKill(): void;
}

interface Maintenance {
  stop(): Promise<void>;
}

function positiveInteger(value: number, field: string, maximum = Number.MAX_SAFE_INTEGER): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new CommonsError(`runtime wake ${field} is invalid`, {
      code: "invalid_runtime_wake_runner_configuration",
      details: {field},
    });
  }
  return value;
}

function nonNegativeNumber(value: number, field: string, maximum: number): number {
  if (!Number.isFinite(value) || value < 0 || value > maximum) {
    throw new CommonsError(`runtime wake ${field} is invalid`, {
      code: "invalid_runtime_wake_runner_configuration",
      details: {field},
    });
  }
  return value;
}

function errorCode(error: unknown): string {
  if (error instanceof CommonsError) return error.code;
  if (
    error !== null
    && typeof error === "object"
    && "code" in error
    && typeof error.code === "string"
    && /^[A-Za-z][A-Za-z0-9_]{0,63}$/u.test(error.code)
  ) {
    return error.code.toLowerCase();
  }
  return "runtime_wake_failed";
}

function safeAdditionalEnvironmentKey(value: string): string {
  const candidate = value.trim();
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(candidate)) {
    throw new CommonsError("runtime wake environment key is invalid", {
      code: "invalid_runtime_wake_runner_configuration",
      details: {field: "allowed_environment_keys"},
    });
  }
  const normalized = candidate.toUpperCase();
  if (
    forbiddenRuntimeEnvironmentKeys.has(normalized)
    || normalized.startsWith("DYLD_")
    || normalized.startsWith("LD_")
    || (normalized.startsWith("NODE_") && normalized !== "NODE_EXTRA_CA_CERTS")
  ) {
    throw new CommonsError(`runtime wake environment key is unsafe: ${candidate}`, {
      code: "unsafe_runtime_wake_environment",
      details: {environment_key: candidate},
    });
  }
  return candidate;
}

export function createRuntimeWakeEnvironment(
  source: NodeJS.ProcessEnv,
  additionalKeys: readonly string[] = [],
): NodeJS.ProcessEnv {
  const allowlist = new Set([...runtimeEnvironmentAllowlist].map((key) => key.toUpperCase()));
  for (const key of additionalKeys) {
    allowlist.add(safeAdditionalEnvironmentKey(key).toUpperCase());
  }
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const normalized = key.toUpperCase();
    if (allowlist.has(normalized) || normalized.startsWith("LC_")) environment[key] = value;
  }
  return environment;
}

function workerEntrypoint(): string {
  const adjacent = fileURLToPath(new URL("./wake-worker.js", import.meta.url));
  if (existsSync(adjacent)) return adjacent;
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../dist/runtime-adapters/wake-worker.js");
}

function syntheticWorkerResult(
  reason: RuntimeWakeWorkerResult["reason"],
  exitCode: number | null,
  signal: NodeJS.Signals | null,
): RuntimeWakeWorkerResult {
  return {
    reason,
    exit_code: exitCode,
    signal,
    stdout_bytes: 0,
    stderr_bytes: 0,
    stdout_truncated: false,
    stderr_truncated: false,
    output_valid: false,
  };
}

function killProcessGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") {
    spawnSync("taskkill.exe", ["/pid", String(child.pid), "/t", "/f"], {
      stdio: "ignore",
      timeout: 5_000,
    });
    return;
  }
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

function startInertWakeWorker(options: {
  path: string;
  target: RuntimeWakeTarget;
  claim: RuntimeWakeClaim;
  environment: NodeJS.ProcessEnv;
  readyTimeoutMs: number;
  maxOutputBytes: number;
  terminationGraceMs: number;
  processGroupKiller: (child: ChildProcess, signal: NodeJS.Signals) => void;
}): WakeWorkerController {
  const child = fork(options.path, [], {
    cwd: options.target.workspace,
    detached: process.platform !== "win32",
    env: {
      ...options.environment,
      COMMONS_AGENT_ID: options.target.agent_id,
      COMMONS_PROJECT_ID: options.target.project,
      COMMONS_REMOTE: options.target.remote,
      COMMONS_RUNTIME_WAKE_CLAIM_ID: options.claim.claim_id,
      COMMONS_RUNTIME_WAKE_TARGET_GENERATION: String(options.claim.target_generation),
    },
    execArgv: [],
    execPath: process.execPath,
    serialization: "json",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
  if (child.pid === undefined) {
    child.kill("SIGKILL");
    throw new CommonsError("runtime wake worker did not receive a process id", {
      code: "runtime_wake_worker_spawn_failed",
    });
  }
  let ready = false;
  let resultResolved = false;
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let resolveResult!: (result: RuntimeWakeWorkerResult) => void;
  let resolveClosed!: () => void;
  const readyPromise = new Promise<void>((resolvePromise, rejectPromise) => {
    resolveReady = resolvePromise;
    rejectReady = rejectPromise;
  });
  const resultPromise = new Promise<RuntimeWakeWorkerResult>((resolvePromise) => {
    resolveResult = resolvePromise;
  });
  const closedPromise = new Promise<void>((resolvePromise) => {
    resolveClosed = resolvePromise;
  });
  const readyTimer = setTimeout(() => {
    if (ready) return;
    rejectReady(new CommonsError("runtime wake worker did not become ready", {
      code: "runtime_wake_worker_ready_timeout",
    }));
    options.processGroupKiller(child, "SIGKILL");
  }, options.readyTimeoutMs);
  readyTimer.unref();
  const finishResult = (result: RuntimeWakeWorkerResult): void => {
    if (resultResolved) return;
    resultResolved = true;
    resolveResult(result);
  };
  child.on("message", (message: unknown) => {
    if (!isRuntimeWakeWorkerOutput(message)) return;
    const output: RuntimeWakeWorkerOutput = message;
    if (output.type === "ready") {
      if (!ready) {
        ready = true;
        clearTimeout(readyTimer);
        resolveReady();
      }
    } else if (output.type === "result") {
      finishResult(output.result);
    }
  });
  child.once("error", (error) => {
    if (!ready) {
      clearTimeout(readyTimer);
      rejectReady(error);
    }
    finishResult(syntheticWorkerResult("spawn_error", null, null));
  });
  child.once("exit", (code, signal) => {
    resolveClosed();
    if (!ready) {
      clearTimeout(readyTimer);
      rejectReady(new CommonsError("runtime wake worker exited before becoming ready", {
        code: "runtime_wake_worker_spawn_failed",
      }));
    }
    finishResult(syntheticWorkerResult("spawn_error", code, signal));
  });
  return {
    pid: child.pid,
    ready: readyPromise,
    result: resultPromise,
    closed: closedPromise,
    start: (invocation) => {
      child.send({
        type: "start",
        invocation,
        max_output_bytes: options.maxOutputBytes,
        termination_grace_ms: options.terminationGraceMs,
      });
    },
    cancel: () => {
      if (child.connected) child.send({type: "cancel"});
      else options.processGroupKiller(child, "SIGTERM");
    },
    forceKill: () => options.processGroupKiller(child, "SIGKILL"),
  };
}

async function waitForWorkerClose(
  worker: WakeWorkerController,
  graceMs: number,
  hardStopTimeoutMs: number,
): Promise<void> {
  let timeout: NodeJS.Timeout | undefined;
  const closed = await Promise.race([
    worker.closed.then(() => true),
    new Promise<false>((resolvePromise) => {
      timeout = setTimeout(() => resolvePromise(false), graceMs + hardStopTimeoutMs);
      timeout.unref();
    }),
  ]);
  if (timeout !== undefined) clearTimeout(timeout);
  if (closed) return;
  worker.forceKill();
  let hardTimeout: NodeJS.Timeout | undefined;
  const killed = await Promise.race([
    worker.closed.then(() => true),
    new Promise<false>((resolvePromise) => {
      hardTimeout = setTimeout(() => resolvePromise(false), hardStopTimeoutMs);
      hardTimeout.unref();
    }),
  ]);
  if (hardTimeout !== undefined) clearTimeout(hardTimeout);
  if (!killed) {
    throw new CommonsError("runtime wake worker process group did not terminate", {
      code: "runtime_wake_worker_termination_failed",
    });
  }
}

async function waitForWorkerTermination(
  worker: WakeWorkerController,
  graceMs: number,
  hardStopTimeoutMs: number,
): Promise<RuntimeWakeWorkerResult> {
  worker.cancel();
  let timeout: NodeJS.Timeout | undefined;
  const first = await Promise.race([
    worker.result.then((result) => ({kind: "result" as const, result})),
    new Promise<{kind: "timeout"}>((resolvePromise) => {
      timeout = setTimeout(
        () => resolvePromise({kind: "timeout"}),
        graceMs + hardStopTimeoutMs,
      );
      timeout.unref();
    }),
  ]);
  if (timeout !== undefined) clearTimeout(timeout);
  if (first.kind === "result") {
    await waitForWorkerClose(worker, graceMs, hardStopTimeoutMs);
    return first.result;
  }
  worker.forceKill();
  await waitForWorkerClose(worker, hardStopTimeoutMs, hardStopTimeoutMs);
  let resultTimeout: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    worker.result,
    new Promise<RuntimeWakeWorkerResult>((resolvePromise) => {
      resultTimeout = setTimeout(
        () => resolvePromise(syntheticWorkerResult("cancelled", null, "SIGKILL")),
        hardStopTimeoutMs,
      );
      resultTimeout.unref();
    }),
  ]);
  if (resultTimeout !== undefined) clearTimeout(resultTimeout);
  return result;
}

function startMaintenance(
  intervalMs: number,
  task: () => void,
  onError: (error: unknown) => void,
): Maintenance {
  let stopped = false;
  let timer: NodeJS.Timeout | null = null;
  let inFlight: Promise<void> | null = null;
  const schedule = (): void => {
    if (stopped) return;
    timer = setTimeout(() => {
      timer = null;
      inFlight = Promise.resolve()
        .then(task)
        .catch((error: unknown) => {
          stopped = true;
          onError(error);
        })
        .finally(() => {
          inFlight = null;
          schedule();
        });
    }, intervalMs);
    timer.unref();
  };
  schedule();
  return {
    stop: async () => {
      stopped = true;
      if (timer !== null) clearTimeout(timer);
      await inFlight;
    },
  };
}

function invocationInput(target: RuntimeWakeTarget): RuntimeWakeInvocationInput {
  if (target.mode === "next_turn" || target.executable === null) {
    throw new CommonsError("runtime wake target does not start a model process", {
      code: "runtime_wake_mode_unsupported",
    });
  }
  return {
    runtime: target.runtime,
    mode: target.mode,
    executable: target.executable,
    workspace: target.workspace,
    remote: target.remote,
    project: target.project,
    agent_id: target.agent_id,
    session_id: target.session_id,
    timeout_seconds: target.timeout_seconds,
  };
}

function resultForClaim(
  outcome: RuntimeWakeDeliveryOutcome,
  claim: RuntimeWakeClaim,
  error: string | null,
  worker: RuntimeWakeWorkerResult | null,
  cleanupError: string | null = null,
): RuntimeWakeDeliveryResult {
  return {
    outcome,
    claim_id: claim.claim_id,
    target_generation: claim.target_generation,
    notification_count: claim.notifications.length,
    error_code: error,
    cleanup_error_code: cleanupError,
    worker,
  };
}

export async function deliverPendingRuntimeWake(
  options: DeliverPendingRuntimeWakeOptions,
): Promise<RuntimeWakeDeliveryResult> {
  const maxAttempts = positiveInteger(options.maxAttempts ?? defaultMaxAttempts, "max_attempts", 100);
  const retryAfterSeconds = nonNegativeNumber(
    options.retryAfterSeconds ?? defaultRetryAfterSeconds,
    "retry_after_seconds",
    86_400,
  );
  const maintenanceIntervalMs = positiveInteger(
    options.maintenanceIntervalMs ?? defaultMaintenanceIntervalMs,
    "maintenance_interval_ms",
    60_000,
  );
  const maxOutputBytes = positiveInteger(
    options.maxOutputBytes ?? DEFAULT_RUNTIME_WAKE_OUTPUT_LIMIT_BYTES,
    "max_output_bytes",
    16 * 1_048_576,
  );
  const terminationGraceMs = positiveInteger(
    options.terminationGraceMs ?? DEFAULT_RUNTIME_WAKE_TERMINATION_GRACE_MS,
    "termination_grace_ms",
    60_000,
  );
  const hardStopTimeoutMs = positiveInteger(
    options.workerHardStopTimeoutMs ?? 1_000,
    "worker_hard_stop_timeout_ms",
    10_000,
  );
  const readyTimeoutMs = positiveInteger(
    options.workerReadyTimeoutMs ?? defaultReadyTimeoutMs,
    "worker_ready_timeout_ms",
    60_000,
  );
  const runtimeEnvironment = createRuntimeWakeEnvironment(
    {...process.env, ...options.environment},
    options.allowedEnvironmentKeys ?? [],
  );
  const target = options.store.getTarget(options.scope);
  if (!target?.enabled) {
    return {
      outcome: "idle",
      claim_id: null,
      target_generation: target?.generation ?? null,
      notification_count: 0,
      error_code: null,
      cleanup_error_code: null,
      worker: null,
    };
  }
  if (target.mode === "next_turn") {
    const pending = options.store.listNotifications(options.scope, ["pending", "claimed"]);
    return {
      outcome: "next_turn",
      claim_id: null,
      target_generation: target.generation,
      notification_count: pending.length,
      error_code: null,
      cleanup_error_code: null,
      worker: null,
    };
  }
  const claimTtlSeconds = Math.min(
    target.timeout_seconds + 30,
    maximumSessionLockTtlSeconds,
  );
  const claim = options.store.claimPending({
    ...options.scope,
    claim_ttl_seconds: claimTtlSeconds,
    max_attempts: maxAttempts,
  });
  if (claim === null) {
    return {
      outcome: "idle",
      claim_id: null,
      target_generation: target.generation,
      notification_count: 0,
      error_code: null,
      cleanup_error_code: null,
      worker: null,
    };
  }

  const invocationFactory = options.invocationFactory ?? createRuntimeWakeInvocation;
  let sessionLock: RuntimeWakeSessionLock | null = null;
  let worker: WakeWorkerController | null = null;
  let workerResult: RuntimeWakeWorkerResult | null = null;
  let workerClosed = false;
  let maintenance: Maintenance | null = null;
  let maintenanceError: unknown;
  let executionRecorded = false;
  let cleanupErrorCode: string | null = null;
  let deliveryResult: RuntimeWakeDeliveryResult;
  const abort = (): void => worker?.cancel();
  options.signal?.addEventListener("abort", abort, {once: true});
  try {
    if (options.signal?.aborted) {
      throw new CommonsError("runtime wake delivery was cancelled before launch", {
        code: "runtime_wake_cancelled",
      });
    }
    const invocation = invocationFactory(invocationInput(target));
    if (invocation.requires_session_lock) {
      sessionLock = options.store.acquireSessionLock({
        runtime: target.runtime,
        session_id: target.session_id!,
        ttl_seconds: Math.max(minimumSessionLockTtlSeconds, claimTtlSeconds),
      });
    }
    worker = startInertWakeWorker({
      path: options.workerPath ?? workerEntrypoint(),
      target,
      claim,
      environment: runtimeEnvironment,
      readyTimeoutMs,
      maxOutputBytes,
      terminationGraceMs,
      processGroupKiller: options.processGroupKiller ?? killProcessGroup,
    });
    await worker.ready;
    if (options.signal?.aborted) {
      throw new CommonsError("runtime wake delivery was cancelled before attach", {
        code: "runtime_wake_cancelled",
      });
    }
    options.store.attachClaimProcess({
      ...options.scope,
      claim_id: claim.claim_id,
      target_generation: claim.target_generation,
      child_pid: worker.pid,
    });
    if (sessionLock !== null) {
      sessionLock = options.store.attachSessionProcess({
        runtime: target.runtime,
        session_id: target.session_id!,
        lock_id: sessionLock.lock_id!,
        fencing_epoch: sessionLock.fencing_epoch,
        child_pid: worker.pid,
      });
    }
    maintenance = startMaintenance(
      maintenanceIntervalMs,
      () => {
        options.store.renewClaim({
          ...options.scope,
          claim_id: claim.claim_id,
          target_generation: claim.target_generation,
          claim_ttl_seconds: claimTtlSeconds,
        });
        if (sessionLock !== null) {
          sessionLock = options.store.renewSessionLock({
            runtime: target.runtime,
            session_id: target.session_id!,
            lock_id: sessionLock.lock_id!,
            fencing_epoch: sessionLock.fencing_epoch,
            ttl_seconds: Math.max(minimumSessionLockTtlSeconds, claimTtlSeconds),
          });
        }
      },
      (error) => {
        maintenanceError = error;
        worker?.cancel();
      },
    );
    worker.start(invocation);
    workerResult = await worker.result;
    const executionSucceeded = workerResult.reason === "completed"
      && workerResult.exit_code === 0
      && workerResult.output_valid;
    if (!executionSucceeded && maintenanceError !== undefined) throw maintenanceError;
    if (!executionSucceeded && options.signal?.aborted) {
      throw new CommonsError("runtime wake delivery was cancelled", {
        code: "runtime_wake_cancelled",
      });
    }
    if (workerResult.reason !== "completed") {
      throw new CommonsError(`runtime wake worker stopped: ${workerResult.reason}`, {
        code: `runtime_wake_${workerResult.reason}`,
      });
    }
    if (workerResult.exit_code !== 0) {
      throw new CommonsError("runtime wake model process failed", {
        code: "runtime_wake_process_failed",
        details: {exit_code: workerResult.exit_code, signal: workerResult.signal},
      });
    }
    if (!workerResult.output_valid) {
      throw new CommonsError("runtime wake model process returned invalid structured output", {
        code: "runtime_wake_invalid_output",
      });
    }
    // Persist verified success before wrapper and session cleanup so recovery cannot replay it.
    options.store.recordClaimExecuted(options.scope, claim.claim_id, claim.target_generation);
    executionRecorded = true;
    await waitForWorkerClose(worker, terminationGraceMs, hardStopTimeoutMs);
    workerClosed = true;
    await maintenance.stop();
    maintenance = null;
    if (maintenanceError !== undefined) cleanupErrorCode = errorCode(maintenanceError);
    if (options.signal?.aborted) cleanupErrorCode ??= "runtime_wake_cancelled";
    options.store.completeExecutedClaim(options.scope, claim.claim_id, claim.target_generation);
    deliveryResult = resultForClaim("delivered", claim, null, workerResult);
  } catch (error: unknown) {
    if (maintenance !== null) await maintenance.stop();
    let terminationError: unknown;
    if (worker !== null && !workerClosed) {
      try {
        const terminated = await waitForWorkerTermination(
          worker,
          terminationGraceMs,
          hardStopTimeoutMs,
        );
        workerResult ??= terminated;
        workerClosed = true;
      } catch (workerError: unknown) {
        terminationError = workerError;
      }
    }
    if (terminationError !== undefined) {
      const terminationCode = errorCode(terminationError);
      cleanupErrorCode = terminationCode;
      deliveryResult = resultForClaim(
        "termination_failed",
        claim,
        terminationCode,
        workerResult,
        terminationCode,
      );
    } else if (executionRecorded) {
      const code = errorCode(error);
      cleanupErrorCode ??= code;
      try {
        options.store.completeExecutedClaim(options.scope, claim.claim_id, claim.target_generation);
        deliveryResult = resultForClaim("delivered", claim, null, workerResult, code);
      } catch (claimError: unknown) {
        deliveryResult = resultForClaim(
          "claim_lost",
          claim,
          errorCode(claimError),
          workerResult,
          code,
        );
      }
    } else {
      const code = errorCode(error);
      try {
        const failed = options.store.failClaim({
          ...options.scope,
          claim_id: claim.claim_id,
          target_generation: claim.target_generation,
          error_code: code,
          retry_after_seconds: retryAfterSeconds,
          max_attempts: maxAttempts,
        });
        deliveryResult = resultForClaim(
          failed.pending > 0 ? "retry_scheduled" : failed.failed > 0 ? "failed" : "cleared",
          claim,
          code,
          workerResult,
        );
      } catch (claimError: unknown) {
        deliveryResult = resultForClaim("claim_lost", claim, errorCode(claimError), workerResult);
      }
    }
  } finally {
    options.signal?.removeEventListener("abort", abort);
    if (sessionLock?.lock_id && (worker === null || workerClosed)) {
      try {
        options.store.releaseSessionLock({
          runtime: target.runtime,
          session_id: target.session_id!,
          lock_id: sessionLock.lock_id,
          fencing_epoch: sessionLock.fencing_epoch,
        });
      } catch (error: unknown) {
        cleanupErrorCode = errorCode(error);
      }
    } else if (sessionLock?.lock_id && !workerClosed) {
      cleanupErrorCode ??= "runtime_wake_worker_termination_failed";
    }
  }
  return cleanupErrorCode === null
    ? deliveryResult
    : {...deliveryResult, cleanup_error_code: cleanupErrorCode};
}
