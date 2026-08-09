import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-sse-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay durable SSE replay", () => {
  it("replays audit events by Last-Event-ID and emits keepalives", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fixture-secret",
      eventPollIntervalMs: 10,
      eventStreamLifetimeMs: 80,
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const headers = {
      Authorization: "Bearer fixture-secret",
      "Content-Type": "application/json",
      "X-Commons-Project": "fixture",
    };
    const sender = (await (
      await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers,
        body: JSON.stringify({runtime: "codex", user_name: "Sergio", handle: "sergio-sender"}),
      })
    ).json()) as Record<string, unknown>;
    const reader = (await (
      await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers,
        body: JSON.stringify({runtime: "codex", user_name: "Sergio", handle: "sergio-reader"}),
      })
    ).json()) as Record<string, unknown>;
    const message = (await (
      await fetch(`${address.url}/v1/messages`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          sender_agent_id: sender["agent_id"],
          recipient: "broadcast",
          body: "PLAN: replay me",
        }),
      })
    ).json()) as Record<string, unknown>;

    const first = await fetch(`${address.url}/v1/events?project_id=fixture&after=0`, {headers});
    expect(first.status).toBe(200);
    expect(first.headers.get("content-type")).toContain("text/event-stream");
    expect(first.headers.get("x-accel-buffering")).toBe("no");
    const firstBody = await first.text();
    expect(firstBody).toContain("event: activity\n");
    expect(firstBody).toContain('"event_type":"message.sent"');
    expect(firstBody).toContain(String(message["message_id"]));
    expect(firstBody).toContain(": keep-alive\n\n");
    const eventIds = Array.from(firstBody.matchAll(/^id: (\d+)$/gmu), (match) => Number(match[1]));
    expect(eventIds.length).toBeGreaterThanOrEqual(3);
    expect(eventIds).toEqual(eventIds.toSorted((left, right) => left - right));
    const messageEventMatch = /id: (\d+)\nevent: activity\ndata: \{[^\n]*"event_type":"message.sent"/u.exec(
      firstBody,
    );
    expect(messageEventMatch).not.toBeNull();
    const messageEventId = Number(messageEventMatch![1]);
    const messageEventData = firstBody
      .split("\n\n")
      .map((frame) => frame.split("\n").find((line) => line.startsWith("data: "))?.slice(6))
      .filter((value): value is string => value !== undefined)
      .map((value) => JSON.parse(value) as Record<string, unknown>)
      .find((event) => event["event_id"] === messageEventId)!;
    expect(messageEventData).toMatchObject({
      stream_id: expect.stringMatching(/^stream_[0-9a-f]{32}$/u),
      event_hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    const checkpoint = await fetch(
      `${address.url}/v1/events/checkpoint?project_id=fixture&after=${String(messageEventId)}`
        + `&binding=v1&stream_id=${String(messageEventData["stream_id"])}`
        + `&event_hash=${String(messageEventData["event_hash"])}`,
      {headers},
    );
    expect(checkpoint.status).toBe(200);
    expect(await checkpoint.json()).toMatchObject({
      stream_id: messageEventData["stream_id"],
      latest_event_id: messageEventId,
      latest_event_hash: messageEventData["event_hash"],
    });
    const divergent = await fetch(
      `${address.url}/v1/events/checkpoint?project_id=fixture&after=${String(messageEventId)}`
        + `&binding=v1&stream_id=${String(messageEventData["stream_id"])}`
        + `&event_hash=${"f".repeat(64)}`,
      {headers},
    );
    expect(divergent.status).toBe(409);
    expect(await divergent.json()).toMatchObject({
      error_code: "event_stream_reset_required",
      details: {
        reason: "cursor_history_diverged",
        stream_id: messageEventData["stream_id"],
      },
    });

    await fetch(`${address.url}/v1/messages/${String(message["message_id"])}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({agent_id: reader["agent_id"]}),
    });
    const replay = await fetch(`${address.url}/v1/events?project_id=fixture`, {
      headers: {...headers, "Last-Event-ID": String(messageEventId)},
    });
    const replayBody = await replay.text();
    expect(replayBody).toContain('"event_type":"message.acked"');
    expect(replayBody).not.toContain('"event_type":"message.sent"');

    const invalid = await fetch(`${address.url}/v1/events?project_id=fixture&after=bad`, {headers});
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toMatchObject({error_code: "invalid_event_cursor"});
  });

  it("closes an active stream promptly during Relay shutdown", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fixture-secret",
      eventPollIntervalMs: 1_000,
      eventStreamLifetimeMs: 30_000,
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const response = await fetch(`${address.url}/v1/events?project_id=fixture`, {
      headers: {Authorization: "Bearer fixture-secret"},
    });
    expect(response.status).toBe(200);
    const started = Date.now();
    await server.close();
    await response.text();
    expect(Date.now() - started).toBeLessThan(1_000);
  });
});
