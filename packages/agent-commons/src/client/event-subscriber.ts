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

export interface EventStreamReset {
  streamId: string;
  reason: string;
  latestEventId: number | null;
  latestEventHash: string | null;
}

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
  /** Clear persisted snapshots and event journals before the cursor moves back to zero. */
  onStreamReset?(reset: EventStreamReset): Promise<void> | void;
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

function eventStreamReset(error: unknown): EventStreamReset | null {
  if (!(error instanceof RemoteClientError) || error.code !== "event_stream_reset_required") {
    return null;
  }
  const streamId = error.details["stream_id"];
  const reason = error.details["reason"];
  const latestEventId = error.details["latest_event_id"];
  const latestEventHash = error.details["latest_event_hash"];
  if (
    typeof streamId !== "string"
    || !/^stream_[0-9a-f]{32}$/u.test(streamId)
    || typeof reason !== "string"
    || (
      latestEventId !== undefined
      && (!Number.isSafeInteger(latestEventId) || Number(latestEventId) < 0)
    )
    || (
      latestEventHash !== undefined
      && latestEventHash !== null
      && (
        typeof latestEventHash !== "string"
        || !/^[0-9a-f]{64}$/u.test(latestEventHash)
      )
    )
  ) {
    throw new RemoteClientError("Relay event reset response is invalid", {
      code: "relay_invalid_response",
      cause: error,
    });
  }
  return {
    streamId,
    reason,
    latestEventId: latestEventId === undefined ? null : Number(latestEventId),
    latestEventHash: latestEventHash === undefined ? null : latestEventHash,
  };
}

function bindingFromEvent(event: RelayEvent): {stream_id: string | null; event_hash: string | null} {
  const streamId = event.stream_id ?? null;
  const eventHash = event.event_hash ?? null;
  if ((streamId === null) !== (eventHash === null)) {
    throw new RemoteClientError("Relay event has an incomplete cursor binding", {
      code: "relay_invalid_response",
    });
  }
  return {stream_id: streamId, event_hash: eventHash};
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
    let checkpoint = options.cursorStore.getCheckpoint(remote, project, options.subscriber);
    let eventId = checkpoint.event_id;
    let reconnectAttempt = 0;
    let nextReconciliationReason: ReconciliationReason = "startup";

    async function resetSubscription(reset: EventStreamReset): Promise<void> {
      const releaseMutation = options.cursorStore.acquireSubscriptionMutation(
        remote,
        project,
        options.subscriber,
      );
      try {
        await options.onStreamReset?.(reset);
        options.cursorStore.reset(remote, project, options.subscriber, reset.streamId);
      } finally {
        releaseMutation();
      }
      checkpoint = options.cursorStore.getCheckpoint(remote, project, options.subscriber);
      eventId = checkpoint.event_id;
      reconnectAttempt = 0;
      nextReconciliationReason = "startup";
    }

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
      if (options.transport.validateEventCursor) {
        try {
          const descriptor = await options.transport.validateEventCursor({
            project,
            afterEventId: eventId,
            cursorBinding: {
              streamId: checkpoint.stream_id,
              eventHash: checkpoint.event_hash,
            },
            signal: options.signal,
          });
          if (descriptor !== null && eventId === 0 && checkpoint.stream_id === null) {
            await resetSubscription({
              streamId: descriptor.streamId,
              reason: "cursor_binding_initialized",
              latestEventId: descriptor.latestEventId,
              latestEventHash: descriptor.latestEventHash,
            });
            continue;
          }
        } catch (error: unknown) {
          if (options.signal.aborted) break;
          const reset = eventStreamReset(error);
          if (reset !== null) {
            await resetSubscription(reset);
            continue;
          }
          if (!retryable(error)) throw error;
          await options.onConnectionError?.(error);
          await waitForRetry(true);
          continue;
        }
      }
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
          cursorBinding: {
            streamId: checkpoint.stream_id,
            eventHash: checkpoint.event_hash,
          },
          signal: options.signal,
        })) {
          streamObservedEvent = true;
          if (event.event_id <= eventId) continue;
          const binding = bindingFromEvent(event);
          if (
            checkpoint.stream_id !== null
            && binding.stream_id !== null
            && checkpoint.stream_id !== binding.stream_id
          ) {
            throw new RemoteClientError("Relay event stream changed while connected", {
              code: "event_stream_reset_required",
              details: {
                stream_id: binding.stream_id,
                reason: "stream_identity_changed_while_connected",
              },
            });
          }
          try {
            await options.applyEvent(event);
          } catch (error: unknown) {
            throw new EventHandlerFailure(error);
          }
          options.cursorStore.save(
            remote,
            project,
            options.subscriber,
            event.event_id,
            binding,
          );
          eventId = event.event_id;
          checkpoint = options.cursorStore.getCheckpoint(remote, project, options.subscriber);
          reconnectAttempt = 0;
          if (!(await reconcileUntilAvailable("event"))) break;
        }
      } catch (error: unknown) {
        if (error instanceof EventHandlerFailure) throw error.original;
        if (options.signal.aborted) break;
        const reset = eventStreamReset(error);
        if (reset !== null) {
          await resetSubscription(reset);
          continue;
        }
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
