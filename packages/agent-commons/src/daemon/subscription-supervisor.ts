import {createRelayClient, runRemoteSubscription} from "../client/index.js";
import type {RelayClient} from "../client/index.js";
import {
  createEventCursorStore,
  createRemoteConfigStore,
  type CommonsEnvironment,
  type CommonsPaths,
} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import type {DateFactory} from "../core/index.js";
import {utcTimestamp} from "../core/index.js";
import {
  openRemoteSubscriptionStore,
  openRuntimeWakeStore,
  REMOTE_SUBSCRIPTION_SCHEMA_VERSION,
  RUNTIME_WAKE_SCHEMA_VERSION,
  type RemoteSubscriptionSnapshot,
  type RemoteSubscriptionScope,
  type RemoteSubscriptionTarget,
  type RuntimeWakeStore,
} from "../storage/index.js";

const DEFAULT_REFRESH_INTERVAL_MS = 1_000;
const DEFAULT_RESTART_DELAYS_MS = [250, 500, 1_000, 2_000, 5_000, 10_000] as const;

export type RemoteSubscriptionWorkerPhase =
  | "starting"
  | "running"
  | "reconnecting"
  | "retrying"
  | "stopping";

export interface RemoteSubscriptionWorkerStatus {
  remote: string;
  project: string;
  subscriber: string;
  agent_id: string;
  phase: RemoteSubscriptionWorkerPhase;
  last_event_id: number;
  last_reconciled_event_id: number;
  last_reconciled_at: string | null;
  last_error_code: string | null;
  last_error_at: string | null;
  connection_errors: number;
  restarts: number;
}

export interface RemoteSubscriptionSupervisorStatus {
  enabled: true;
  ready: boolean;
  readiness_error_code:
    | "subscription_registry_unavailable"
    | "subscription_workers_missing"
    | "subscription_workers_starting"
    | "subscription_workers_reconnecting"
    | "subscription_workers_degraded"
    | null;
  configured: number;
  running: number;
  reconnecting: number;
  degraded: number;
  registry_schema_version: number;
  registry_supported_schema_version: number;
  runtime_wake_schema_version: number;
  runtime_wake_supported_schema_version: number;
  registry_error_code: string | null;
  workers: RemoteSubscriptionWorkerStatus[];
}

export interface RemoteSubscriptionSupervisorOptions {
  paths: CommonsPaths;
  environment?: CommonsEnvironment;
  version?: string;
  refreshIntervalMs?: number;
  eventStreamTimeoutMs?: number;
  restartDelaysMs?: readonly number[];
  now?: DateFactory;
  onWakeReconciled?(scope: {
    remote: string;
    project: string;
    subscriber: string;
    agent_id: string;
    event_id: number;
  }): Promise<void> | void;
}

export interface RunningRemoteSubscriptionSupervisor {
  getTarget(scope: RemoteSubscriptionScope): RemoteSubscriptionTarget | null;
  status(): RemoteSubscriptionSupervisorStatus;
  refresh(): Promise<void>;
  close(): Promise<void>;
  wait(): Promise<void>;
}

interface Worker {
  target: RemoteSubscriptionTarget;
  controller: AbortController;
  status: RemoteSubscriptionWorkerStatus;
  promise: Promise<void>;
  settled: boolean;
}

function targetKey(target: Pick<RemoteSubscriptionTarget, "remote" | "project" | "subscriber">): string {
  return JSON.stringify([target.remote, target.project, target.subscriber]);
}

function sameTarget(left: RemoteSubscriptionTarget, right: RemoteSubscriptionTarget): boolean {
  return (
    left.remote === right.remote &&
    left.project === right.project &&
    left.subscriber === right.subscriber &&
    left.agent_id === right.agent_id &&
    left.enabled === right.enabled &&
    left.updated_at === right.updated_at
  );
}

function positiveInteger(value: number, label: string): number {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new CommonsError(`${label} must be a positive integer`, {
      code: "invalid_subscriber_configuration",
      details: {[label]: value},
    });
  }
  return value;
}

function retryDelays(values: readonly number[]): readonly number[] {
  if (
    values.length === 0 ||
    values.some((value) => !Number.isSafeInteger(value) || value < 0)
  ) {
    throw new CommonsError("subscriber restart delays must be non-negative integers", {
      code: "invalid_subscriber_configuration",
    });
  }
  return values;
}

function errorCode(error: unknown): string {
  if (error instanceof CommonsError) return error.code;
  if (
    error !== null &&
    typeof error === "object" &&
    "code" in error &&
    typeof error.code === "string" &&
    /^[A-Z][A-Z0-9_]{1,63}$/u.test(error.code)
  ) {
    return error.code.toLowerCase();
  }
  return "remote_subscriber_failed";
}

async function sleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || milliseconds <= 0) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(finish, milliseconds);
    function finish(): void {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    }
    signal.addEventListener("abort", finish, {once: true});
  });
}

function copyStatus(status: RemoteSubscriptionWorkerStatus): RemoteSubscriptionWorkerStatus {
  return {...status};
}

export function runtimeWakeReconciliationInput(snapshot: RemoteSubscriptionSnapshot): {
  messageIds: string[];
  windowComplete: boolean;
} {
  const inbox = snapshot.state["inbox"];
  if (inbox === null || typeof inbox !== "object" || Array.isArray(inbox)) {
    throw new CommonsError("subscription snapshot has no inbox state", {
      code: "runtime_wake_reconciliation_invalid",
    });
  }
  const messages = "messages" in inbox ? inbox.messages : null;
  const page = "page" in inbox ? inbox.page : null;
  if (
    !Array.isArray(messages)
    || page === null
    || typeof page !== "object"
    || Array.isArray(page)
    || !("window_complete" in page)
    || typeof page.window_complete !== "boolean"
  ) {
    throw new CommonsError("subscription snapshot inbox metadata is invalid", {
      code: "runtime_wake_reconciliation_invalid",
    });
  }
  const messageIds: string[] = [];
  for (const message of messages) {
    if (message === null || typeof message !== "object" || Array.isArray(message)) {
      throw new CommonsError("subscription snapshot contains a malformed inbox message", {
        code: "runtime_wake_reconciliation_invalid",
      });
    }
    const messageId = "message_id" in message ? message.message_id : null;
    if (
      typeof messageId !== "string"
      || messageId.length === 0
      || messageId.length > 512
      || messageId.trim() !== messageId
      || messageId.includes("\0")
    ) {
      throw new CommonsError("subscription snapshot contains a message without an id", {
        code: "runtime_wake_reconciliation_invalid",
      });
    }
    messageIds.push(messageId);
  }
  return {
    messageIds,
    windowComplete: page.window_complete,
  };
}

export async function startRemoteSubscriptionSupervisor(
  options: RemoteSubscriptionSupervisorOptions,
): Promise<RunningRemoteSubscriptionSupervisor> {
  const environment = options.environment ?? process.env;
  const now = options.now ?? (() => new Date());
  const refreshIntervalMs = positiveInteger(
    options.refreshIntervalMs ?? DEFAULT_REFRESH_INTERVAL_MS,
    "refresh_interval_ms",
  );
  const eventStreamTimeoutMs = positiveInteger(
    options.eventStreamTimeoutMs ?? 35_000,
    "event_stream_timeout_ms",
  );
  const delays = retryDelays(options.restartDelaysMs ?? DEFAULT_RESTART_DELAYS_MS);
  const store = openRemoteSubscriptionStore({paths: options.paths, now});
  let wakes: RuntimeWakeStore;
  try {
    wakes = openRuntimeWakeStore({paths: options.paths, now});
  } catch (error: unknown) {
    store.close();
    throw error;
  }
  const cursors = createEventCursorStore({paths: options.paths, now});
  const remotes = createRemoteConfigStore({paths: options.paths, environment});
  const controller = new AbortController();
  const workers = new Map<string, Worker>();
  let configured = 0;
  let registryErrorCode: string | null = null;
  let closing = false;

  async function runWorker(worker: Worker): Promise<void> {
    let attempt = 0;
    const signal = worker.controller.signal;
    while (!signal.aborted) {
      worker.status.phase = attempt === 0 ? "starting" : "retrying";
      let client: RelayClient | null = null;
      try {
        client = createRelayClient({
          config: remotes,
          remote: worker.target.remote,
          project: worker.target.project,
          environment,
          eventStreamTimeoutMs,
          signal,
          userAgent: `Commons/${options.version ?? "development"} commonsd`,
        });
        worker.status.last_event_id = cursors.get(
          worker.target.remote,
          worker.target.project,
          worker.target.subscriber,
        );
        await runRemoteSubscription({
          client,
          cursorStore: cursors,
          store,
          subscriber: worker.target.subscriber,
          agentId: worker.target.agent_id,
          project: worker.target.project,
          signal,
          onEventPersisted: (event) => {
            worker.status.last_event_id = event.event_id;
          },
          onReconciled: async (snapshot) => {
            const unread = runtimeWakeReconciliationInput(snapshot);
            wakes.reconcileUnreadMessages({
              remote: snapshot.remote,
              project: snapshot.project,
              subscriber: snapshot.subscriber,
              agent_id: snapshot.agent_id,
              event_id: snapshot.event_id,
              message_ids: unread.messageIds,
              window_complete: unread.windowComplete,
            });
            await options.onWakeReconciled?.({
              remote: snapshot.remote,
              project: snapshot.project,
              subscriber: snapshot.subscriber,
              agent_id: snapshot.agent_id,
              event_id: snapshot.event_id,
            });
            worker.status.phase = "running";
            worker.status.last_reconciled_event_id = snapshot.event_id;
            worker.status.last_reconciled_at = snapshot.reconciled_at;
            worker.status.last_error_code = null;
            worker.status.last_error_at = null;
            if (snapshot.reason === "event") attempt = 0;
          },
          onConnectionError: (error) => {
            worker.status.phase = "reconnecting";
            worker.status.connection_errors += 1;
            worker.status.last_error_code = error.code;
            worker.status.last_error_at = utcTimestamp(now);
          },
        });
        if (!signal.aborted) {
          throw new CommonsError("remote subscriber stopped unexpectedly", {
            code: "remote_subscriber_stopped",
          });
        }
      } catch (error: unknown) {
        if (signal.aborted) break;
        worker.status.phase = "retrying";
        worker.status.last_error_code = errorCode(error);
        worker.status.last_error_at = utcTimestamp(now);
        worker.status.restarts += 1;
        const delay = delays[Math.min(attempt, delays.length - 1)]!;
        attempt += 1;
        await sleep(delay, signal);
      } finally {
        try {
          await client?.close();
        } catch (error: unknown) {
          if (!signal.aborted) {
            worker.status.last_error_code = errorCode(error);
            worker.status.last_error_at = utcTimestamp(now);
          }
        }
      }
    }
    worker.status.phase = "stopping";
  }

  function startWorker(target: RemoteSubscriptionTarget): void {
    const status: RemoteSubscriptionWorkerStatus = {
      remote: target.remote,
      project: target.project,
      subscriber: target.subscriber,
      agent_id: target.agent_id,
      phase: "starting",
      last_event_id: 0,
      last_reconciled_event_id: 0,
      last_reconciled_at: null,
      last_error_code: null,
      last_error_at: null,
      connection_errors: 0,
      restarts: 0,
    };
    const worker: Worker = {
      target,
      controller: new AbortController(),
      status,
      promise: Promise.resolve(),
      settled: false,
    };
    worker.promise = runWorker(worker)
      .catch((error: unknown) => {
        worker.status.phase = "retrying";
        worker.status.last_error_code = errorCode(error);
        worker.status.last_error_at = utcTimestamp(now);
      })
      .finally(() => {
        worker.settled = true;
      });
    workers.set(targetKey(target), worker);
  }

  async function stopWorker(key: string, worker: Worker): Promise<void> {
    worker.status.phase = "stopping";
    worker.controller.abort();
    await worker.promise;
    if (workers.get(key) === worker) workers.delete(key);
  }

  async function synchronizeTargets(): Promise<void> {
    if (controller.signal.aborted) return;
    let targets: RemoteSubscriptionTarget[];
    try {
      targets = store.listTargets(true);
      configured = targets.length;
      registryErrorCode = null;
    } catch (error: unknown) {
      registryErrorCode = errorCode(error);
      return;
    }
    const expected = new Map(targets.map((target) => [targetKey(target), target]));
    for (const [key, worker] of [...workers]) {
      const target = expected.get(key);
      if (worker.settled) {
        workers.delete(key);
      } else if (!target || !sameTarget(worker.target, target)) {
        await stopWorker(key, worker);
      }
    }
    if (controller.signal.aborted) return;
    for (const [key, target] of expected) {
      if (!workers.has(key)) startWorker(target);
    }
  }

  await synchronizeTargets();
  const loopPromise = (async () => {
    while (!controller.signal.aborted) {
      await sleep(refreshIntervalMs, controller.signal);
      await synchronizeTargets();
    }
  })();

  async function close(): Promise<void> {
    if (closing) return loopPromise;
    closing = true;
    controller.abort();
    for (const worker of workers.values()) worker.controller.abort();
    await loopPromise;
    await Promise.all([...workers.values()].map((worker) => worker.promise));
    workers.clear();
    try {
      store.close();
    } finally {
      wakes.close();
    }
  }

  return {
    getTarget: (scope) => store.getTarget(scope),
    status: () => {
      const statuses = [...workers.values()]
        .map((worker) => copyStatus(worker.status))
        .sort((left, right) =>
          targetKey(left).localeCompare(targetKey(right), "en", {sensitivity: "variant"}),
        );
      const running = statuses.filter((status) => status.phase === "running").length;
      const reconnecting = statuses.filter((status) => status.phase === "reconnecting").length;
      const degraded = statuses.filter(
        (status) => status.phase === "retrying" || status.last_error_code !== null,
      ).length;
      const readinessErrorCode =
        registryErrorCode !== null
          ? "subscription_registry_unavailable"
          : statuses.length !== configured
            ? "subscription_workers_missing"
            : reconnecting > 0
              ? "subscription_workers_reconnecting"
              : degraded > 0
                ? "subscription_workers_degraded"
                : running !== configured
                  ? "subscription_workers_starting"
                  : null;
      return {
        enabled: true,
        ready: readinessErrorCode === null,
        readiness_error_code: readinessErrorCode,
        configured,
        running,
        reconnecting,
        degraded,
        registry_schema_version: store.schemaVersion(),
        registry_supported_schema_version: REMOTE_SUBSCRIPTION_SCHEMA_VERSION,
        runtime_wake_schema_version: wakes.schemaVersion(),
        runtime_wake_supported_schema_version: RUNTIME_WAKE_SCHEMA_VERSION,
        registry_error_code: registryErrorCode,
        workers: statuses,
      };
    },
    refresh: synchronizeTargets,
    close,
    wait: () => loopPromise,
  };
}
