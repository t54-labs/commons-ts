import {describe, expect, it} from "vitest";
import {parseRelayEventStream} from "../src/client/sse.js";

function chunkedStream(value: string, sizes: readonly number[]): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(value);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      let offset = 0;
      let index = 0;
      while (offset < bytes.length) {
        const size = sizes[index % sizes.length] ?? 1;
        controller.enqueue(bytes.slice(offset, Math.min(bytes.length, offset + size)));
        offset += size;
        index += 1;
      }
      controller.close();
    },
  });
}

describe("SSE parser", () => {
  it("decodes CRLF and UTF-8 split across arbitrary chunks", async () => {
    const data = JSON.stringify({
      event_id: 7,
      project_id: "fixture",
      event_type: "message.sent",
      actor_agent_id: "agent_sender",
      resource_id: null,
      payload: {body: "协作消息"},
      created_at: "2026-08-05T22:45:00Z",
    });
    const stream = chunkedStream(
      `: keep-alive\r\nid: 7\r\nevent: activity\r\ndata: ${data}\r\n\r\n`,
      [1, 2, 5, 3],
    );
    const events = [];
    for await (const event of parseRelayEventStream(stream)) events.push(event);

    expect(events).toEqual([
      expect.objectContaining({
        event_id: 7,
        event_type: "message.sent",
        payload: {body: "协作消息"},
      }),
    ]);
  });

  it("rejects an event whose wire id and JSON id disagree", async () => {
    const stream = chunkedStream(
      `id: 8\ndata: ${JSON.stringify({
        event_id: 7,
        project_id: "fixture",
        event_type: "message.sent",
        actor_agent_id: null,
        resource_id: null,
        payload: {},
        created_at: "2026-08-05T22:45:00Z",
      })}\n\n`,
      [13],
    );

    await expect(async () => {
      for await (const _event of parseRelayEventStream(stream)) {
        // The parser must fail before exposing a mismatched event.
      }
    }).rejects.toMatchObject({code: "relay_event_invalid"});
  });

  it("applies the byte limit per event instead of per network chunk", async () => {
    const payload = Array.from({length: 12}, (_, index) => {
      const eventId = index + 1;
      return `id: ${eventId}\ndata: ${JSON.stringify({
        event_id: eventId,
        project_id: "fixture",
        event_type: "message.sent",
        actor_agent_id: "agent_sender",
        resource_id: null,
        payload: {body: `message-${eventId}`},
        created_at: "2026-08-05T22:45:00Z",
      })}\n\n`;
    }).join("");
    const events = [];

    for await (const event of parseRelayEventStream(chunkedStream(payload, [100_000]), {
      maxEventBytes: 512,
    })) {
      events.push(event);
    }

    expect(events).toHaveLength(12);
    expect(events.at(-1)).toMatchObject({event_id: 12});
  });

  it("rejects an event that violates the runtime wire schema", async () => {
    const stream = chunkedStream(
      `id: 9\ndata: ${JSON.stringify({
        event_id: 9,
        project_id: "fixture",
        event_type: "",
        actor_agent_id: null,
        resource_id: null,
        payload: {},
        created_at: "not-a-timestamp",
      })}\n\n`,
      [1_000],
    );

    await expect(async () => {
      for await (const _event of parseRelayEventStream(stream)) {
        // Invalid wire data must never reach the subscriber.
      }
    }).rejects.toMatchObject({code: "relay_event_invalid"});
  });

  it("classifies a transport read failure as reconnectable", async () => {
    const stream = new ReadableStream<Uint8Array>({
      pull() {
        throw new TypeError("terminated");
      },
    });

    await expect(async () => {
      for await (const _event of parseRelayEventStream(stream)) {
        // A failed transport cannot expose a partial event.
      }
    }).rejects.toMatchObject({code: "relay_connection_failed"});
  });

  it("keeps malformed UTF-8 non-retryable", async () => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(Uint8Array.from([0xc3, 0x28]));
        controller.close();
      },
    });

    await expect(async () => {
      for await (const _event of parseRelayEventStream(stream)) {
        // Invalid wire bytes cannot become a reconnect loop.
      }
    }).rejects.toMatchObject({code: "relay_event_invalid"});
  });

  it("cancels a blocked stream when its signal is aborted", async () => {
    let cancelled = false;
    const stream = new ReadableStream<Uint8Array>({
      cancel() {
        cancelled = true;
      },
    });
    const controller = new AbortController();
    const iterator = parseRelayEventStream(stream, {signal: controller.signal});
    const pending = iterator.next();
    await Promise.resolve();
    controller.abort();
    const outcome = await Promise.race([
      pending.then(() => "stopped"),
      new Promise<string>((resolve) => setTimeout(() => resolve("timed-out"), 100)),
    ]);

    expect(outcome).toBe("stopped");
    expect(cancelled).toBe(true);
  });
});
