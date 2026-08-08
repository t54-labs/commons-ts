import type {CommonsEnvironment, CommonsPaths} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {DateFactory} from "../core/index.js";
import {utcTimestamp} from "../core/index.js";
import {
  deliverPendingRuntimeWake,
  type DeliverPendingRuntimeWakeOptions,
  type RuntimeWakeDeliveryResult,
} from "../runtime-adapters/index.js";
import {
  openRuntimeWakeStore,
  RUNTIME_WAKE_SCHEMA_VERSION,
  type RemoteSubscriptionTarget,
  type RuntimeWakeActivation,
  type RuntimeWakeScope,
  type RuntimeWakeTarget,
} from "../storage/index.js";

const DEFAULT_POLL_INTERVAL_MS = 1_000;
const DEFAULT_CONCURRENCY = 2;
const DEFAULT_ERROR_RETRY_MS = 5_000;
const MAXIMUM_ERROR_RETRY_MS = 60_000;
const DEFAULT_ACTIVATION_RECOVERY_SECONDS = 30;

export type RuntimeWakeSupervisorWorkerPhase =
  | "idle"
  | "activating"
  | "waiting_next_turn"
  | "running"
  | "retrying"
  | "failed"
  | "stopping";

export interface RuntimeWakeSupervisorWorkerStatus extends RuntimeWakeScope {
  agent_id: string;
  runtime: RuntimeWakeTarget["runtime"];
  mode: RuntimeWakeTarget["mode"];
  target_generation: number;
  activation_pending: boolean;
  phase: RuntimeWakeSupervisorWorkerPhase;
  pending: number;
  claimed: number;
  failed: number;
  deliveries: number;
  last_outcome: RuntimeWakeDeliveryResult["outcome"] | null;
  last_error_code: string | null;
  last_attempt_at: string | null;
  last_completed_at: string | null;
}

export interface RuntimeWakeSupervisorStatus {
  enabled: true;
  ready: boolean;
  readiness_error_code: string | null;
  configured: number;
  automatic: number;
  running: number;
  waiting_next_turn: number;
  activating: number;
  stale_activations: number;
  degraded: number;
  concurrency: number;
  schema_version: number;
  supported_schema_version: number;
  registry_error_code: string | null;
  workers: RuntimeWakeSupervisorWorkerStatus[];
}

export interface RuntimeWakeSupervisorOptions {
  paths: CommonsPaths;
  environment?: CommonsEnvironment;
  pollIntervalMs?: number;
  concurrency?: number;
  activationRecoverySeconds?: number;
  allowedEnvironmentKeys?: readonly string[];
  getSubscriptionTarget?(scope: RuntimeWakeScope): RemoteSubscriptionTarget | null;
  now?: DateFactory;
  deliver?: (
    options: DeliverPendingRuntimeWakeOptions,
  ) => Promise<RuntimeWakeDeliveryResult>;
}

export interface RunningRuntimeWakeSupervisor {
  notify(scope?: RuntimeWakeScope): void;
  status(): RuntimeWakeSupervisorStatus;
  refresh(): Promise<void>;
  close(): Promise<void>;
  wait(): Promise<void>;
}

interface InternalStatus extends RuntimeWakeSupervisorWorkerStatus {
  consecutive_failures: number;
  next_attempt_at: number;
}

interface Delivery {
  target: RuntimeWakeTarget;
  controller: AbortController;
  promise: Promise<void>;
}

function positiveInteger(value: number, field: string, maximum: number): number {
  if (!Number.isSafeInteger(value) || value <= 0 || value > maximum) {
    throw new CommonsError(`runtime wake supervisor ${field} is invalid`, {
      code: "invalid_runtime_wake_supervisor_configuration",
      details: {field},
    });
  }
  return value;
}

function targetKey(
  target: Pick<RuntimeWakeTarget, "remote" | "project" | "subscriber">,
): string {
  return JSON.stringify([target.remote, target.project, target.subscriber]);
}

function sameTarget(left: RuntimeWakeTarget, right: RuntimeWakeTarget): boolean {
  return (
    targetKey(left) === targetKey(right)
    && left.agent_id === right.agent_id
    && left.generation === right.generation
    && left.enabled === right.enabled
  );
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
  return "runtime_wake_supervisor_failed";
}

function copyStatus(status: InternalStatus): RuntimeWakeSupervisorWorkerStatus {
  const {
    consecutive_failures: _consecutiveFailures,
    next_attempt_at: _nextAttemptAt,
    ...copy
  } = status;
  return copy;
}

function emptyStatus(target: RuntimeWakeTarget): InternalStatus {
  return {
    remote: target.remote,
    project: target.project,
    subscriber: target.subscriber,
    agent_id: target.agent_id,
    runtime: target.runtime,
    mode: target.mode,
    target_generation: target.generation,
    activation_pending: false,
    phase: "idle",
    pending: 0,
    claimed: 0,
    failed: 0,
    deliveries: 0,
    last_outcome: null,
    last_error_code: null,
    last_attempt_at: null,
    last_completed_at: null,
    consecutive_failures: 0,
    next_attempt_at: 0,
  };
}

function retryDelay(failures: number): number {
  return Math.min(
    MAXIMUM_ERROR_RETRY_MS,
    DEFAULT_ERROR_RETRY_MS * (2 ** Math.max(0, failures - 1)),
  );
}

export async function startRuntimeWakeSupervisor(
  options: RuntimeWakeSupervisorOptions,
): Promise<RunningRuntimeWakeSupervisor> {
  const now = options.now ?? (() => new Date());
  const environment = options.environment ?? process.env;
  const pollIntervalMs = positiveInteger(
    options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
    "poll_interval_ms",
    60_000,
  );
  const concurrency = positiveInteger(
    options.concurrency ?? DEFAULT_CONCURRENCY,
    "concurrency",
    64,
  );
  const activationRecoverySeconds = positiveInteger(
    options.activationRecoverySeconds ?? DEFAULT_ACTIVATION_RECOVERY_SECONDS,
    "activation_recovery_seconds",
    3_600,
  );
  const deliver = options.deliver ?? deliverPendingRuntimeWake;
  const store = openRuntimeWakeStore({paths: options.paths, now});
  const controller = new AbortController();
  const deliveries = new Map<string, Delivery>();
  const statuses = new Map<string, InternalStatus>();
  let configured = 0;
  let activating = 0;
  let staleActivations = 0;
  let registryErrorCode: string | null = null;
  let closing = false;
  let closePromise: Promise<void> | null = null;
  let wakeWaiter: (() => void) | null = null;

  function notify(): void {
    const waiter = wakeWaiter;
    wakeWaiter = null;
    waiter?.();
  }

  async function waitForWork(): Promise<void> {
    if (controller.signal.aborted) return;
    await new Promise<void>((resolvePromise) => {
      let settled = false;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", finish);
        if (wakeWaiter === finish) wakeWaiter = null;
        resolvePromise();
      };
      const timer = setTimeout(finish, pollIntervalMs);
      timer.unref();
      wakeWaiter = finish;
      controller.signal.addEventListener("abort", finish, {once: true});
    });
  }

  function reconcileStatus(
    target: RuntimeWakeTarget,
    activationPending: boolean,
    activationStale: boolean,
  ): InternalStatus {
    const key = targetKey(target);
    const previous = statuses.get(key);
    const status = previous
      && previous.agent_id === target.agent_id
      && previous.target_generation === target.generation
      ? previous
      : emptyStatus(target);
    status.agent_id = target.agent_id;
    status.runtime = target.runtime;
    status.mode = target.mode;
    status.target_generation = target.generation;
    status.activation_pending = activationPending;
    const notifications = store.listNotifications(target);
    status.pending = notifications.filter((item) => item.state === "pending").length;
    status.claimed = notifications.filter((item) => item.state === "claimed").length;
    status.failed = notifications.filter((item) => item.state === "failed").length;
    if (deliveries.has(key)) {
      status.phase = closing ? "stopping" : "running";
    } else if (activationStale) {
      status.phase = "failed";
      status.last_error_code = "runtime_wake_activation_stalled";
    } else if (status.activation_pending) {
      status.phase = "activating";
    } else if (target.mode === "next_turn" && status.pending + status.claimed > 0) {
      status.phase = "waiting_next_turn";
    } else if (status.next_attempt_at > now().getTime()) {
      status.phase = "retrying";
    } else if (status.failed > 0 && status.pending === 0 && status.claimed === 0) {
      status.phase = "failed";
    } else {
      status.phase = "idle";
    }
    if (
      !activationStale
      && status.last_error_code === "runtime_wake_activation_stalled"
    ) {
      status.last_error_code = null;
    }
    statuses.set(key, status);
    return status;
  }

  function startDelivery(target: RuntimeWakeTarget, status: InternalStatus): void {
    const key = targetKey(target);
    const deliveryController = new AbortController();
    status.phase = "running";
    status.last_attempt_at = utcTimestamp(now);
    const promise = Promise.resolve()
      .then(async () => deliver({
        store,
        scope: target,
        signal: deliveryController.signal,
        environment,
        ...(options.allowedEnvironmentKeys === undefined
          ? {}
          : {allowedEnvironmentKeys: options.allowedEnvironmentKeys}),
      }))
      .then((result) => {
        status.last_outcome = result.outcome;
        status.last_error_code = result.error_code ?? result.cleanup_error_code;
        status.last_completed_at = utcTimestamp(now);
        if (result.outcome === "delivered") status.deliveries += 1;
        if (result.outcome === "idle") {
          status.consecutive_failures = 0;
          status.next_attempt_at = now().getTime() + pollIntervalMs;
        } else if (
          result.outcome === "retry_scheduled"
          || result.outcome === "claim_lost"
          || result.outcome === "termination_failed"
        ) {
          status.consecutive_failures += 1;
          status.next_attempt_at = now().getTime() + retryDelay(status.consecutive_failures);
        } else {
          status.consecutive_failures = 0;
          status.next_attempt_at = 0;
        }
      })
      .catch((error: unknown) => {
        status.last_outcome = null;
        status.last_error_code = errorCode(error);
        status.last_completed_at = utcTimestamp(now);
        status.consecutive_failures += 1;
        status.next_attempt_at = now().getTime() + retryDelay(status.consecutive_failures);
      })
      .finally(() => {
        if (deliveries.get(key)?.controller === deliveryController) deliveries.delete(key);
        notify();
      });
    deliveries.set(key, {target, controller: deliveryController, promise});
  }

  async function synchronize(): Promise<void> {
    if (controller.signal.aborted) return;
    let targets: RuntimeWakeTarget[];
    let activations: RuntimeWakeActivation[];
    try {
      targets = store.listTargets(true);
      activations = store.listActivations();
      configured = targets.length;
      registryErrorCode = null;
    } catch (error: unknown) {
      registryErrorCode = errorCode(error);
      return;
    }
    const activationByKey = new Map(
      activations.map((activation) => [targetKey(activation), activation]),
    );
    const staleActivationKeys = new Set<string>();
    const nowMilliseconds = now().getTime();
    for (const activation of activations) {
      const key = targetKey(activation);
      const startedAt = Date.parse(activation.started_at);
      const stale = !Number.isFinite(startedAt)
        || startedAt > nowMilliseconds + 5_000
        || nowMilliseconds - startedAt >= activationRecoverySeconds * 1_000;
      if (!stale) continue;
      let subscriptionTarget: RemoteSubscriptionTarget | null = null;
      try {
        subscriptionTarget = options.getSubscriptionTarget?.(activation) ?? null;
      } catch {
        staleActivationKeys.add(key);
        continue;
      }
      const subscriptionUpdatedAt = subscriptionTarget === null
        ? Number.NaN
        : Date.parse(subscriptionTarget.updated_at);
      if (
        subscriptionTarget !== null
        && subscriptionTarget.enabled
        && subscriptionTarget.agent_id === activation.agent_id
        && Number.isFinite(subscriptionUpdatedAt)
        && Number.isFinite(startedAt)
        && subscriptionUpdatedAt > startedAt
      ) {
        try {
          store.completeActivation({...activation, agent_id: activation.agent_id});
          activationByKey.delete(key);
        } catch {
          staleActivationKeys.add(key);
        }
      } else {
        staleActivationKeys.add(key);
      }
    }
    activating = activationByKey.size - staleActivationKeys.size;
    staleActivations = staleActivationKeys.size;
    const expected = new Map(targets.map((target) => [targetKey(target), target]));
    for (const [key, delivery] of deliveries) {
      const target = expected.get(key);
      if (!target || !sameTarget(delivery.target, target)) delivery.controller.abort();
    }
    for (const key of [...statuses.keys()]) {
      if (!expected.has(key) && !deliveries.has(key)) statuses.delete(key);
    }
    const candidates: Array<{target: RuntimeWakeTarget; status: InternalStatus}> = [];
    for (const target of targets) {
      const key = targetKey(target);
      const status = reconcileStatus(
        target,
        activationByKey.has(key),
        staleActivationKeys.has(key),
      );
      if (
        target.mode !== "next_turn"
        && !status.activation_pending
        && status.pending + status.claimed > 0
        && status.next_attempt_at <= now().getTime()
        && !deliveries.has(targetKey(target))
      ) {
        candidates.push({target, status});
      }
    }
    candidates.sort((left, right) => targetKey(left.target).localeCompare(
      targetKey(right.target),
      "en",
      {sensitivity: "variant"},
    ));
    let available = Math.max(0, concurrency - deliveries.size);
    for (const candidate of candidates) {
      if (available === 0) break;
      startDelivery(candidate.target, candidate.status);
      available -= 1;
    }
  }

  await synchronize();
  const loopPromise = (async () => {
    while (!controller.signal.aborted) {
      await waitForWork();
      await synchronize();
    }
  })();

  async function close(): Promise<void> {
    closePromise ??= (async () => {
      closing = true;
      controller.abort();
      notify();
      for (const delivery of deliveries.values()) delivery.controller.abort();
      await loopPromise;
      await Promise.all([...deliveries.values()].map((delivery) => delivery.promise));
      deliveries.clear();
      store.close();
    })();
    await closePromise;
  }

  return {
    notify: () => notify(),
    status: () => {
      const workers = [...statuses.values()]
        .map(copyStatus)
        .sort((left, right) => targetKey(left).localeCompare(
          targetKey(right),
          "en",
          {sensitivity: "variant"},
        ));
      const running = workers.filter((worker) => worker.phase === "running").length;
      const waitingNextTurn = workers.filter(
        (worker) => worker.phase === "waiting_next_turn",
      ).length;
      const degraded = workers.filter(
        (worker) => worker.phase === "retrying" || worker.phase === "failed",
      ).length + Math.max(
        0,
        staleActivations - workers.filter(
          (worker) => worker.last_error_code === "runtime_wake_activation_stalled",
        ).length,
      );
      const readinessErrorCode = registryErrorCode !== null
        ? "runtime_wake_registry_unavailable"
        : staleActivations > 0
          ? "runtime_wake_activation_stalled"
          : activating > 0
            ? "runtime_wake_activation_in_progress"
            : degraded > 0
              ? "runtime_wake_targets_degraded"
              : null;
      return {
        enabled: true,
        ready: readinessErrorCode === null,
        readiness_error_code: readinessErrorCode,
        configured,
        automatic: workers.filter((worker) => worker.mode !== "next_turn").length,
        running,
        waiting_next_turn: waitingNextTurn,
        activating,
        stale_activations: staleActivations,
        degraded,
        concurrency,
        schema_version: store.schemaVersion(),
        supported_schema_version: RUNTIME_WAKE_SCHEMA_VERSION,
        registry_error_code: registryErrorCode,
        workers,
      };
    },
    refresh: synchronize,
    close,
    wait: () => loopPromise,
  };
}
