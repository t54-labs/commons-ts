import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  createRelayClient,
  runEventSubscriber,
  type RelayClient,
  type RelayEventTransport,
} from "../src/client/index.js";
import {
  createCommonsPaths,
  createEventCursorStore,
  createRemoteConfigStore,
} from "../src/config/index.js";
import {RemoteClientError, type RelayEvent} from "../src/contracts/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const clients: RelayClient[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-event-subscriber-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.close()));
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

async function fixture(): Promise<{
  client: RelayClient;
  cursorStore: ReturnType<typeof createEventCursorStore>;
  relayPaths: ReturnType<typeof createCommonsPaths>;
  server: RelayServer;
  port: number;
  sender: Record<string, unknown>;
}> {
  const root = makeTemporaryDirectory();
  const paths = createCommonsPaths({COMMONS_HOME: join(root, "client-home")});
  const relayPaths = createCommonsPaths({COMMONS_HOME: join(root, "relay-home")});
  const server = createRelayServer({
    paths: relayPaths,
    token: "fixture-secret",
    eventPollIntervalMs: 10,
    eventStreamLifetimeMs: 60,
  });
  servers.push(server);
  const address = await server.listen({host: "127.0.0.1", port: 0});
  const config = createRemoteConfigStore({
    paths,
    environment: {COMMONS_RELAY_TOKEN: "fixture-secret"},
  });
  config.add({name: "default", url: address.url, project: "fixture"});
  const client = createRelayClient({config, environment: {}, eventStreamTimeoutMs: 500});
  clients.push(client);
  const sender = await client.registerAgent({
    runtime: "codex",
    user_name: "Sergio",
    handle: "sergio-sender",
  });
  await client.registerAgent({
    runtime: "claude-code",
    user_name: "Sergio",
    handle: "sergio-reader",
  });
  return {
    client,
    cursorStore: createEventCursorStore({paths}),
    relayPaths,
    server,
    port: address.port,
    sender,
  };
}

describe("durable reconnecting event subscriber", () => {
  it("persists only handled events and suppresses them after restart", async () => {
    const {client, cursorStore, sender} = await fixture();
    await client.sendMessage({
      sender_agent_id: sender["agent_id"],
      recipient: "broadcast",
      body: "first message",
    });
    const firstController = new AbortController();
    const firstEvents: RelayEvent[] = [];
    let firstApplied: RelayEvent | null = null;
    await runEventSubscriber({
      transport: client,
      cursorStore,
      subscriber: "agent_reader",
      signal: firstController.signal,
      retryDelaysMs: [1],
      jitter: (value) => value,
      applyEvent: async (event) => {
        firstEvents.push(event);
        firstApplied = event;
      },
      reconcile: async (reason, eventId) => {
        if (reason !== "event") return;
        expect(cursorStore.get("default", "fixture", "agent_reader")).toBe(eventId);
        if (firstApplied?.event_type === "message.sent") firstController.abort();
      },
    });
    const persisted = cursorStore.get("default", "fixture", "agent_reader");
    expect(persisted).toBeGreaterThan(0);
    expect(cursorStore.getCheckpoint("default", "fixture", "agent_reader")).toMatchObject({
      event_id: persisted,
      stream_id: expect.stringMatching(/^stream_[0-9a-f]{32}$/u),
      event_hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
    });
    expect(firstEvents.some((event) => event.event_type === "message.sent")).toBe(true);

    await client.sendMessage({
      sender_agent_id: sender["agent_id"],
      recipient: "broadcast",
      body: "second message",
    });
    const secondController = new AbortController();
    const secondEvents: RelayEvent[] = [];
    let secondApplied: RelayEvent | null = null;
    await runEventSubscriber({
      transport: client,
      cursorStore,
      subscriber: "agent_reader",
      signal: secondController.signal,
      retryDelaysMs: [1],
      jitter: (value) => value,
      applyEvent: async (event) => {
        secondEvents.push(event);
        secondApplied = event;
      },
      reconcile: async (reason, eventId) => {
        if (reason !== "event") return;
        expect(cursorStore.get("default", "fixture", "agent_reader")).toBe(eventId);
        if (secondApplied?.event_type === "message.sent") secondController.abort();
      },
    });
    expect(secondEvents).toHaveLength(1);
    expect(secondEvents[0]).toMatchObject({event_type: "message.sent"});
    expect(secondEvents[0]!.event_id).toBeGreaterThan(persisted);
  });

  it("reconciles after a normal stream rollover before reconnecting", async () => {
    const {client, cursorStore} = await fixture();
    const controller = new AbortController();
    const reasons: string[] = [];
    await runEventSubscriber({
      transport: client,
      cursorStore,
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [1],
      jitter: (value) => value,
      applyEvent: async () => undefined,
      reconcile: async (reason) => {
        reasons.push(reason);
        if (reason === "reconnect") controller.abort();
      },
    });
    expect(reasons[0]).toBe("startup");
    expect(reasons).toContain("event");
    expect(reasons.at(-1)).toBe("reconnect");
  });

  it("clears durable subscription state before resetting a divergent cursor", async () => {
    const paths = createCommonsPaths({
      COMMONS_HOME: join(makeTemporaryDirectory(), "client-home"),
    });
    const cursorStore = createEventCursorStore({paths});
    const oldStream = `stream_${"1".repeat(32)}`;
    const replacementStream = `stream_${"2".repeat(32)}`;
    cursorStore.reset("default", "fixture", "agent_reader", oldStream);
    cursorStore.save("default", "fixture", "agent_reader", 5, {
      stream_id: oldStream,
      event_hash: "a".repeat(64),
    });
    const controller = new AbortController();
    const sequence: string[] = [];
    let validations = 0;
    const transport: RelayEventTransport = {
      remoteName: "default",
      resolveProject: () => "fixture",
      validateEventCursor: async () => {
        validations += 1;
        if (validations === 1) {
          throw new RemoteClientError("cursor diverged", {
            code: "event_stream_reset_required",
            details: {
              stream_id: replacementStream,
              reason: "cursor_history_diverged",
              latest_event_id: 1,
              latest_event_hash: "b".repeat(64),
            },
          });
        }
        return {
          streamId: replacementStream,
          latestEventId: 1,
          latestEventHash: "b".repeat(64),
        };
      },
      streamEvents: async function* () {
        yield {
          event_id: 1,
          project_id: "fixture",
          event_type: "message.sent",
          actor_agent_id: "agent_writer",
          resource_id: "msg_new",
          payload: {message_id: "msg_new"},
          stream_id: replacementStream,
          event_hash: "b".repeat(64),
          created_at: "2026-08-09T10:10:00Z",
        };
      },
    };

    await runEventSubscriber({
      transport,
      cursorStore,
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [0],
      healthyStreamMinimumMs: 0,
      jitter: () => 0,
      onStreamReset: () => {
        sequence.push("clear-state");
        expect(cursorStore.get("default", "fixture", "agent_reader")).toBe(5);
      },
      applyEvent: () => {
        sequence.push("apply-event");
      },
      reconcile: (reason, eventId) => {
        sequence.push(`${reason}:${String(eventId)}`);
        if (reason === "event") controller.abort();
      },
    });

    expect(sequence).toEqual(["clear-state", "startup:0", "apply-event", "event:1"]);
    expect(cursorStore.getCheckpoint("default", "fixture", "agent_reader")).toMatchObject({
      event_id: 1,
      stream_id: replacementStream,
      event_hash: "b".repeat(64),
    });
  });

  it("does not escalate backoff across healthy stream rollovers", async () => {
    const {client, cursorStore} = await fixture();
    const controller = new AbortController();
    const delays: number[] = [];
    let reconnects = 0;
    await runEventSubscriber({
      transport: client,
      cursorStore,
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [3, 7, 11],
      healthyStreamMinimumMs: 0,
      jitter: (value) => value,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      applyEvent: async () => undefined,
      reconcile: async (reason) => {
        if (reason !== "reconnect") return;
        reconnects += 1;
        if (reconnects === 3) controller.abort();
      },
    });

    expect(delays).toEqual([3, 3, 3]);
  });

  it("escalates bounded backoff across consecutive connection failures", async () => {
    const paths = createCommonsPaths({
      COMMONS_HOME: join(makeTemporaryDirectory(), "client-home"),
    });
    const controller = new AbortController();
    const delays: number[] = [];
    let failures = 0;
    const transport: RelayEventTransport = {
      remoteName: "default",
      resolveProject: () => "fixture",
      streamEvents: async function* () {
        throw new RemoteClientError("temporarily unavailable", {
          code: "proxy_temporarily_unavailable",
          details: {http_status: 503},
        });
      },
    };

    await runEventSubscriber({
      transport,
      cursorStore: createEventCursorStore({paths}),
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [3, 7, 11],
      jitter: (value) => value,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      reconcile: async () => undefined,
      applyEvent: async () => undefined,
      onConnectionError: async () => {
        failures += 1;
        if (failures === 3) controller.abort();
      },
    });

    expect(delays).toEqual([3, 7]);
  });

  it("retries transient reconciliation failures instead of exiting", async () => {
    const paths = createCommonsPaths({
      COMMONS_HOME: join(makeTemporaryDirectory(), "client-home"),
    });
    const controller = new AbortController();
    const delays: number[] = [];
    let reconciliationAttempts = 0;
    const transport: RelayEventTransport = {
      remoteName: "default",
      resolveProject: () => "fixture",
      streamEvents: async function* () {
        return;
      },
    };

    await runEventSubscriber({
      transport,
      cursorStore: createEventCursorStore({paths}),
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [3, 7, 11],
      jitter: (value) => value,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      applyEvent: async () => undefined,
      reconcile: async () => {
        reconciliationAttempts += 1;
        if (reconciliationAttempts < 3) {
          throw new RemoteClientError("Relay is restarting", {
            code: "relay_connection_failed",
          });
        }
        controller.abort();
      },
    });

    expect(reconciliationAttempts).toBe(3);
    expect(delays).toEqual([3, 7]);
  });

  it("backs off when a stream repeatedly ends before becoming healthy", async () => {
    const paths = createCommonsPaths({
      COMMONS_HOME: join(makeTemporaryDirectory(), "client-home"),
    });
    const controller = new AbortController();
    const delays: number[] = [];
    let failures = 0;
    const transport: RelayEventTransport = {
      remoteName: "default",
      resolveProject: () => "fixture",
      streamEvents: async function* () {
        return;
      },
    };

    await runEventSubscriber({
      transport,
      cursorStore: createEventCursorStore({paths}),
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [3, 7, 11],
      healthyStreamMinimumMs: 1_000,
      jitter: (value) => value,
      sleep: async (milliseconds) => {
        delays.push(milliseconds);
      },
      reconcile: async () => undefined,
      applyEvent: async () => undefined,
      onConnectionError: async (error) => {
        expect(error.code).toBe("relay_stream_ended_early");
        failures += 1;
        if (failures === 3) controller.abort();
      },
    });

    expect(delays).toEqual([3, 7]);
  });

  it("does not advance the cursor when the event handler fails", async () => {
    const {client, cursorStore, sender} = await fixture();
    await client.sendMessage({
      sender_agent_id: sender["agent_id"],
      recipient: "broadcast",
      body: "must retry",
    });
    let failedEventId = 0;

    await expect(
      runEventSubscriber({
        transport: client,
        cursorStore,
        subscriber: "agent_reader",
        signal: new AbortController().signal,
        retryDelaysMs: [1],
        jitter: (value) => value,
        reconcile: async () => undefined,
        applyEvent: async (event) => {
          if (event.event_type !== "message.sent") return;
          failedEventId = event.event_id;
          throw new Error("handler failed");
        },
      }),
    ).rejects.toThrowError("handler failed");
    const cursorBeforeRetry = cursorStore.get("default", "fixture", "agent_reader");
    expect(cursorBeforeRetry).toBeGreaterThan(0);
    expect(cursorBeforeRetry).toBeLessThan(failedEventId);

    const controller = new AbortController();
    const replayed: RelayEvent[] = [];
    await runEventSubscriber({
      transport: client,
      cursorStore,
      subscriber: "agent_reader",
      signal: controller.signal,
      retryDelaysMs: [1],
      jitter: (value) => value,
      reconcile: async () => undefined,
      applyEvent: async (event) => {
        replayed.push(event);
        if (event.event_type === "message.sent") controller.abort();
      },
    });
    expect(replayed.map((event) => event.event_id)).toEqual([failedEventId]);
    expect(cursorStore.get("default", "fixture", "agent_reader")).toBe(failedEventId);
  });

  it("reconciles and resumes from its cursor after a Relay restart", async () => {
    const {client, cursorStore, relayPaths, server, port, sender} = await fixture();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(3_000)]);
    const reasons: string[] = [];
    let receivedAfterRestart = false;
    let resolveFirstEvent!: () => void;
    const firstEvent = new Promise<void>((resolve) => {
      resolveFirstEvent = resolve;
    });
    const subscriber = runEventSubscriber({
      transport: client,
      cursorStore,
      subscriber: "agent_reader",
      signal,
      retryDelaysMs: [5, 10],
      jitter: (value) => value,
      reconcile: async (reason) => {
        reasons.push(reason);
      },
      applyEvent: async (event) => {
        resolveFirstEvent();
        if (event.event_type === "message.sent") {
          receivedAfterRestart = true;
          controller.abort();
        }
      },
    });

    await Promise.race([
      firstEvent,
      subscriber.then(() => {
        throw new Error("subscriber ended before receiving the initial replay");
      }),
    ]);
    await server.close();
    const replacement = createRelayServer({
      paths: relayPaths,
      token: "fixture-secret",
      eventPollIntervalMs: 10,
      eventStreamLifetimeMs: 60,
    });
    servers.push(replacement);
    const replacementAddress = await replacement.listen({host: "127.0.0.1", port});
    const publisherConfig = createRemoteConfigStore({
      paths: createCommonsPaths({COMMONS_HOME: join(makeTemporaryDirectory(), "publisher-config")}),
      environment: {COMMONS_RELAY_TOKEN: "fixture-secret"},
    });
    publisherConfig.add({name: "default", url: replacementAddress.url, project: "fixture"});
    const replacementPublisher = createRelayClient({config: publisherConfig, environment: {}});
    clients.push(replacementPublisher);
    try {
      await replacementPublisher.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "after restart",
      });
      await subscriber;
    } finally {
      controller.abort();
      await subscriber.catch(() => undefined);
    }

    expect(signal.aborted).toBe(true);
    expect(receivedAfterRestart).toBe(true);
    expect(reasons).toContain("reconnect");
    expect(cursorStore.get("default", "fixture", "agent_reader")).toBeGreaterThan(0);
  });
});
