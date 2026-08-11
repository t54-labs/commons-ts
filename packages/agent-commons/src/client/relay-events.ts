import {RemoteClientError} from "../contracts/index.js";
import type {RelayEvent} from "../contracts/index.js";
import {canonicalJson} from "../core/index.js";
import type {
  RelayEventStreamDescriptor,
  RelayEventStreamOptions,
} from "./event-transport.js";
import type {CreateRelayClientOptions} from "./relay-client-types.js";
import {
  cookiePair,
  errorFromHttpResponse,
  readBoundedJson,
  requestUrl,
} from "./relay-http.js";
import {isRecord} from "./relay-response.js";
import type {RelayTransport} from "./relay-transport.js";
import {parseRelayEventStream} from "./sse.js";
import type {Response as UndiciResponse} from "undici";

const DEFAULT_EVENT_STREAM_TIMEOUT_MS = 35_000;

function eventCursor(options: RelayEventStreamOptions): number {
  const afterEventId = options.afterEventId ?? 0;
  if (!Number.isSafeInteger(afterEventId) || afterEventId < 0) {
    throw new RemoteClientError("event cursor must be a non-negative safe integer", {
      code: "invalid_event_cursor",
    });
  }
  return afterEventId;
}

function validateStreamBinding(options: RelayEventStreamOptions, afterEventId: number): void {
  const binding = options.cursorBinding ?? {streamId: null, eventHash: null};
  if (
    (binding.streamId !== null && !/^stream_[0-9a-f]{32}$/u.test(binding.streamId)) ||
    (binding.eventHash !== null && !/^[0-9a-f]{64}$/u.test(binding.eventHash)) ||
    (binding.eventHash !== null && binding.streamId === null) ||
    (afterEventId === 0 && binding.eventHash !== null)
  ) {
    throw new RemoteClientError("event cursor binding is invalid", {
      code: "invalid_event_cursor_binding",
    });
  }
}

async function openLegacyEventStream(
  transport: RelayTransport,
  remote: ReturnType<RelayTransport["currentRemote"]>,
  project: string,
  afterEventId: number,
  signal: AbortSignal,
): Promise<UndiciResponse> {
  const sessionUrl = requestUrl(remote, "/v1/console/session", {});
  const sessionResponse = await transport.fetch(sessionUrl, {
    method: "POST",
    headers: {
      Accept: "application/json",
      "Content-Type": "application/json",
      "User-Agent": transport.userAgent,
    },
    body: canonicalJson({token: transport.consoleTokenFor(remote)}),
    dispatcher: transport.dispatcherFor(sessionUrl),
    signal,
    redirect: "error",
  });
  if (!sessionResponse.ok) {
    throw await errorFromHttpResponse(sessionResponse, transport.maxResponseBytes);
  }
  const sessionCookie = cookiePair(sessionResponse);
  await readBoundedJson(sessionResponse, transport.maxResponseBytes);
  const url = requestUrl(remote, "/v1/console/events", {
    project_id: project,
    after: afterEventId,
  });
  return transport.fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      Cookie: sessionCookie,
      "Last-Event-ID": String(afterEventId),
      "User-Agent": transport.userAgent,
      "X-Commons-Project": project,
    },
    dispatcher: transport.dispatcherFor(url),
    signal,
    redirect: "error",
  });
}

async function openEventStream(
  transport: RelayTransport,
  project: string,
  afterEventId: number,
  options: RelayEventStreamOptions,
  signal: AbortSignal,
): Promise<UndiciResponse> {
  const remote = transport.currentRemote();
  const binding = options.cursorBinding ?? {streamId: null, eventHash: null};
  const url = requestUrl(remote, "/v1/events", {project_id: project, after: afterEventId});
  const response = await transport.fetch(url, {
    method: "GET",
    headers: {
      Accept: "text/event-stream",
      Authorization: transport.authorizationFor(remote),
      "Last-Event-ID": String(afterEventId),
      "User-Agent": transport.userAgent,
      "X-Commons-Event-Binding": "v1",
      ...(binding.streamId === null ? {} : {"X-Commons-Event-Stream-ID": binding.streamId}),
      ...(binding.eventHash === null ? {} : {"X-Commons-Event-Hash": binding.eventHash}),
      "X-Commons-Project": project,
    },
    dispatcher: transport.dispatcherFor(url),
    signal,
    redirect: "error",
  });
  if (response.status !== 404) return response;
  await response.body?.cancel();
  return openLegacyEventStream(transport, remote, project, afterEventId, signal);
}

async function requireEventStream(
  response: UndiciResponse,
  maxResponseBytes: number,
): Promise<ReadableStream<Uint8Array>> {
  if (!response.ok) throw await errorFromHttpResponse(response, maxResponseBytes);
  if (!response.headers.get("content-type")?.toLowerCase().includes("text/event-stream")) {
    await response.body?.cancel();
    throw new RemoteClientError("Relay event endpoint did not return an event stream", {
      code: "relay_invalid_response",
      remediation: "Check that the remote runs a compatible Commons Relay.",
    });
  }
  if (!response.body) {
    throw new RemoteClientError("Relay event stream has no response body", {
      code: "relay_invalid_response",
    });
  }
  return response.body;
}

export interface RelayEventMethods {
  validateEventCursor(
    options?: RelayEventStreamOptions,
  ): Promise<RelayEventStreamDescriptor | null>;
  streamEvents(options?: RelayEventStreamOptions): AsyncGenerator<RelayEvent>;
  close(): void;
}

export function createRelayEventMethods(
  transport: RelayTransport,
  options: Pick<CreateRelayClientOptions, "eventStreamTimeoutMs">,
): RelayEventMethods {
  const eventStreamTimeoutMs =
    options.eventStreamTimeoutMs ?? DEFAULT_EVENT_STREAM_TIMEOUT_MS;
  if (!Number.isSafeInteger(eventStreamTimeoutMs) || eventStreamTimeoutMs <= 0) {
    throw new RemoteClientError("relay event stream timeout must be a positive integer", {
      code: "relay_timeout_invalid",
    });
  }

  const activeStreamControllers = new Set<AbortController>();
  let closed = false;

  async function validateEventCursor(
    streamOptions: RelayEventStreamOptions = {},
  ): Promise<RelayEventStreamDescriptor | null> {
    const project = transport.resolveProject(streamOptions.project);
    const afterEventId = eventCursor(streamOptions);
    const binding = streamOptions.cursorBinding ?? {streamId: null, eventHash: null};
    let response: unknown;
    try {
      response = await transport.request<unknown>({
        method: "GET",
        path: "/v1/events/checkpoint",
        project,
        query: {
          after: afterEventId,
          binding: "v1",
          stream_id: binding.streamId ?? undefined,
          event_hash: binding.eventHash ?? undefined,
        },
      });
    } catch (error: unknown) {
      if (
        error instanceof RemoteClientError &&
        (error.code === "relay_http_404" || Number(error.details["http_status"]) === 404)
      ) {
        return null;
      }
      throw error;
    }
    if (
      !isRecord(response) ||
      typeof response["stream_id"] !== "string" ||
      !/^stream_[0-9a-f]{32}$/u.test(response["stream_id"]) ||
      !Number.isSafeInteger(response["latest_event_id"]) ||
      Number(response["latest_event_id"]) < 0 ||
      (response["latest_event_hash"] !== null &&
        (typeof response["latest_event_hash"] !== "string" ||
          !/^[0-9a-f]{64}$/u.test(response["latest_event_hash"])))
    ) {
      throw new RemoteClientError("Relay event checkpoint response is invalid", {
        code: "relay_invalid_response",
      });
    }
    return {
      streamId: response["stream_id"],
      latestEventId: Number(response["latest_event_id"]),
      latestEventHash: response["latest_event_hash"] as string | null,
    };
  }

  async function* streamEvents(
    streamOptions: RelayEventStreamOptions = {},
  ): AsyncGenerator<RelayEvent> {
    if (closed || transport.isClosed()) {
      throw new RemoteClientError("relay client is closed", {code: "relay_client_closed"});
    }
    const project = transport.resolveProject(streamOptions.project);
    const afterEventId = eventCursor(streamOptions);
    validateStreamBinding(streamOptions, afterEventId);
    const controller = new AbortController();
    let timedOut = false;
    const onExternalAbort = (): void => controller.abort();
    const externalSignals = [transport.signal, streamOptions.signal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    );
    for (const signal of externalSignals) {
      signal.addEventListener("abort", onExternalAbort, {once: true});
    }
    if (externalSignals.some((signal) => signal.aborted)) controller.abort();
    activeStreamControllers.add(controller);
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, eventStreamTimeoutMs);
    try {
      const response = await openEventStream(
        transport,
        project,
        afterEventId,
        streamOptions,
        controller.signal,
      );
      const body = await requireEventStream(response, transport.maxResponseBytes);
      for await (const event of parseRelayEventStream(body, {
        signal: controller.signal,
      })) {
        yield event;
      }
      if (timedOut) {
        throw new RemoteClientError(
          `relay event stream timed out after ${eventStreamTimeoutMs}ms`,
          {
            code: "relay_stream_timeout",
            details: {timeout_ms: eventStreamTimeoutMs},
          },
        );
      }
    } catch (error: unknown) {
      if (externalSignals.some((signal) => signal.aborted) || closed || transport.isClosed()) return;
      if (error instanceof RemoteClientError) throw error;
      if (timedOut) {
        throw new RemoteClientError(
          `relay event stream timed out after ${eventStreamTimeoutMs}ms`,
          {
            code: "relay_stream_timeout",
            details: {timeout_ms: eventStreamTimeoutMs},
            cause: error,
          },
        );
      }
      throw new RemoteClientError(`relay event stream failed: ${String(error)}`, {
        code: "relay_connection_failed",
        remediation: "Check the Relay URL, TLS, proxy, and network reachability.",
        cause: error,
      });
    } finally {
      clearTimeout(timer);
      activeStreamControllers.delete(controller);
      for (const signal of externalSignals) signal.removeEventListener("abort", onExternalAbort);
      controller.abort();
    }
  }

  function close(): void {
    if (closed) return;
    closed = true;
    for (const controller of activeStreamControllers) controller.abort();
  }

  return {validateEventCursor, streamEvents, close};
}
