import type {EventCursorStore} from "../config/index.js";
import {RemoteClientError} from "../contracts/index.js";
import type {RelayEvent} from "../contracts/index.js";
import type {RelayEventTransport} from "./event-transport.js";

const DEFAULT_RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 5_000, 10_000] as const;
const DEFAULT_HEALTHY_STREAM_MINIMUM_MS = 1_000;
const RETRYABLE_ERROR_CODES = new Set([
  "relay_connection_failed",
  "relay_stream_timeout",
  "relay_http_502",
  "relay_http_503",
  "relay_http_504",
]);

export type ReconciliationReason = "startup" | "reconnect" | "event";

export interface RunEventSubscriberOptions {
  transport: RelayEventTransport;
  cursorStore: EventCursorStore;
  subscriber: string;
  project?: string;
  signal: AbortSignal;
  /** Durably and idempotently apply an event without acknowledging remote delivery. */
  applyEvent(event: RelayEvent): Promise<void> | void;
  /** Reconcile and acknowledge durable state after the cursor has advanced. */
  reconcile(reason: ReconciliationReason, eventId: number): Promise<void> | void;
  onConnectionError?(error: RemoteClientError): Promise<void> | void;
  retryDelaysMs?: readonly number[];
  healthyStreamMinimumMs?: number;
  jitter?: (milliseconds: number) => number;
  sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

class EventHandlerFailure extends Error {
  constructor(readonly original: unknown) {
    super("Relay event handler failed", {cause: original});
  }
}

function retryable(error: unknown): error is RemoteClientError {
  const httpStatus =
    error instanceof RemoteClientError ? Number(error.details["http_status"]) : Number.NaN;
  return (
    error instanceof RemoteClientError &&
    ([502, 503, 504].includes(httpStatus) || RETRYABLE_ERROR_CODES.has(error.code))
  );
}

function defaultJitter(milliseconds: number): number {
  return Math.max(0, Math.round(milliseconds * (0.8 + Math.random() * 0.4)));
}

async function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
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

export async function runEventSubscriber(options: RunEventSubscriberOptions): Promise<void> {
  const project = options.transport.resolveProject(options.project);
  const remote = options.transport.remoteName;
  const retryDelays = options.retryDelaysMs ?? DEFAULT_RETRY_DELAYS_MS;
  const healthyStreamMinimumMs =
    options.healthyStreamMinimumMs ?? DEFAULT_HEALTHY_STREAM_MINIMUM_MS;
  if (
    retryDelays.length === 0 ||
    retryDelays.some((value) => !Number.isSafeInteger(value) || value < 0)
  ) {
    throw new RemoteClientError("subscriber retry delays must be non-negative integers", {
      code: "relay_retry_delay_invalid",
    });
  }
  if (!Number.isSafeInteger(healthyStreamMinimumMs) || healthyStreamMinimumMs < 0) {
    throw new RemoteClientError(
      "subscriber healthy stream threshold must be a non-negative integer",
      {code: "relay_stream_threshold_invalid"},
    );
  }
  const jitter = options.jitter ?? defaultJitter;
  const sleep = options.sleep ?? defaultSleep;
  const releaseSubscriber = options.cursorStore.acquireSubscriber(
    remote,
    project,
    options.subscriber,
  );
  try {
    let eventId = options.cursorStore.get(remote, project, options.subscriber);
    let reconnectAttempt = 0;
    let nextReconciliationReason: ReconciliationReason = "startup";

    async function waitForRetry(failed: boolean): Promise<void> {
      if (options.signal.aborted) return;
      const delayIndex = failed ? Math.min(reconnectAttempt, retryDelays.length - 1) : 0;
      const baseDelay = retryDelays[delayIndex]!;
      const jitteredDelay = jitter(baseDelay);
      if (!Number.isFinite(jitteredDelay) || jitteredDelay < 0) {
        throw new RemoteClientError("subscriber jitter returned an invalid delay", {
          code: "relay_retry_delay_invalid",
        });
      }
      await sleep(Math.min(60_000, Math.round(jitteredDelay)), options.signal);
      reconnectAttempt = failed ? reconnectAttempt + 1 : 0;
    }

    async function reconcileUntilAvailable(reason: ReconciliationReason): Promise<boolean> {
      while (!options.signal.aborted) {
        try {
          await options.reconcile(reason, eventId);
          return true;
        } catch (error: unknown) {
          if (options.signal.aborted) return false;
          if (!retryable(error)) throw error;
          await options.onConnectionError?.(error);
          await waitForRetry(true);
        }
      }
      return false;
    }

    while (!options.signal.aborted) {
      if (!(await reconcileUntilAvailable(nextReconciliationReason)) || options.signal.aborted) {
        break;
      }
      const streamStartedAt = Date.now();
      let streamObservedEvent = false;
      let streamFailure: RemoteClientError | null = null;
      try {
        for await (const event of options.transport.streamEvents({
          project,
          afterEventId: eventId,
          signal: options.signal,
        })) {
          streamObservedEvent = true;
          if (event.event_id <= eventId) continue;
          try {
            await options.applyEvent(event);
          } catch (error: unknown) {
            throw new EventHandlerFailure(error);
          }
          options.cursorStore.save(remote, project, options.subscriber, event.event_id);
          eventId = event.event_id;
          reconnectAttempt = 0;
          if (!(await reconcileUntilAvailable("event"))) break;
        }
      } catch (error: unknown) {
        if (error instanceof EventHandlerFailure) throw error.original;
        if (options.signal.aborted) break;
        if (!retryable(error)) throw error;
        streamFailure = error;
      }
      if (options.signal.aborted) break;
      if (
        streamFailure === null &&
        !streamObservedEvent &&
        Date.now() - streamStartedAt < healthyStreamMinimumMs
      ) {
        streamFailure = new RemoteClientError("Relay event stream ended before it became healthy", {
          code: "relay_stream_ended_early",
          details: {healthy_stream_minimum_ms: healthyStreamMinimumMs},
        });
      }
      nextReconciliationReason = "reconnect";
      if (streamFailure) await options.onConnectionError?.(streamFailure);
      await waitForRetry(streamFailure !== null);
    }
  } finally {
    releaseSubscriber();
  }
}
