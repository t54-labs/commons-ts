import {RelayEventValidator, RemoteClientError} from "../contracts/index.js";
import type {RelayEvent} from "../contracts/index.js";

const DEFAULT_MAX_EVENT_BYTES = 1_048_576;

function decodeEvent(id: string | null, data: string[]): RelayEvent | null {
  if (data.length === 0) return null;
  if (id === null || !/^\d+$/u.test(id)) {
    throw new RemoteClientError("Relay event is missing a valid numeric id", {
      code: "relay_event_invalid",
    });
  }
  const eventId = Number(id);
  if (!Number.isSafeInteger(eventId) || eventId < 0) {
    throw new RemoteClientError("Relay event id is outside the safe integer range", {
      code: "relay_event_invalid",
    });
  }
  let value: unknown;
  try {
    value = JSON.parse(data.join("\n"));
  } catch (error: unknown) {
    throw new RemoteClientError("Relay event data is not valid JSON", {
      code: "relay_event_invalid",
      cause: error,
    });
  }
  if (
    !RelayEventValidator.Check(value) ||
    value["event_id"] !== eventId ||
    !Number.isFinite(Date.parse(value["created_at"]))
  ) {
    throw new RemoteClientError("Relay event data does not match the event contract", {
      code: "relay_event_invalid",
      details: {event_id: eventId},
    });
  }
  return value;
}

export async function* parseRelayEventStream(
  body: ReadableStream<Uint8Array>,
  options: {signal?: AbortSignal; maxEventBytes?: number} = {},
): AsyncGenerator<RelayEvent> {
  const maxEventBytes = options.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
  if (!Number.isSafeInteger(maxEventBytes) || maxEventBytes <= 0) {
    throw new RemoteClientError("Relay event limit must be a positive integer", {
      code: "relay_event_limit_invalid",
    });
  }
  const reader = body.getReader();
  const abortReader = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  options.signal?.addEventListener("abort", abortReader, {once: true});
  if (options.signal?.aborted) abortReader();
  const decoder = new TextDecoder("utf-8", {fatal: true});
  let buffer = "";
  let eventId: string | null = null;
  let data: string[] = [];
  let eventBytes = 0;
  try {
    while (!options.signal?.aborted) {
      let done: boolean;
      let value: Uint8Array | undefined;
      try {
        const readResult = await reader.read();
        done = readResult.done;
        value = readResult.value;
      } catch (error: unknown) {
        if (options.signal?.aborted) return;
        throw new RemoteClientError("Relay event stream was interrupted", {
          code: "relay_connection_failed",
          cause: error,
        });
      }
      if (done || value === undefined) break;
      buffer += decoder.decode(value, {stream: true});
      while (true) {
        const newline = buffer.indexOf("\n");
        if (newline === -1) break;
        let line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        eventBytes += Buffer.byteLength(line, "utf8") + 1;
        if (eventBytes > maxEventBytes) {
          throw new RemoteClientError("Relay event exceeds the client limit", {
            code: "relay_event_too_large",
            details: {max_bytes: maxEventBytes},
          });
        }
        if (line === "") {
          const event = decodeEvent(eventId, data);
          eventId = null;
          data = [];
          eventBytes = 0;
          if (event) yield event;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let fieldValue = colon === -1 ? "" : line.slice(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        if (field === "id") {
          if (fieldValue.includes("\0")) {
            throw new RemoteClientError("Relay event id contains a null character", {
              code: "relay_event_invalid",
            });
          }
          eventId = fieldValue;
        } else if (field === "data") {
          data.push(fieldValue);
        }
      }
      if (Buffer.byteLength(buffer, "utf8") + eventBytes > maxEventBytes) {
        throw new RemoteClientError("Relay event exceeds the client limit", {
          code: "relay_event_too_large",
          details: {max_bytes: maxEventBytes},
        });
      }
    }
    decoder.decode();
  } catch (error: unknown) {
    if (error instanceof RemoteClientError) throw error;
    if (options.signal?.aborted) return;
    throw new RemoteClientError("Relay event stream could not be decoded", {
      code: "relay_event_invalid",
      cause: error,
    });
  } finally {
    options.signal?.removeEventListener("abort", abortReader);
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}
