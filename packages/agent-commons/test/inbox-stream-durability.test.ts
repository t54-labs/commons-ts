import Database from "better-sqlite3";
import {copyFileSync, mkdtempSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  createRelayClient,
  createRemoteReconciliationService,
  runEventSubscriber,
  runRemoteSubscription,
  type RelayClient,
  type RelayEventTransport,
} from "../src/client/index.js";
import {
  createCommonsPaths,
  createEventCursorStore,
  createRemoteConfigStore,
  type CommonsPaths,
} from "../src/config/index.js";
import type {RelayEvent} from "../src/contracts/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";
import {
  openRelayStore,
  openRemoteSubscriptionStore,
  type RelayStore,
} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

interface DurabilityFixture {
  address: string;
  client: RelayClient;
  clientPaths: CommonsPaths;
  projectId: string;
  readerId: string;
  relayPaths: CommonsPaths;
  senderId: string;
  sent: Array<{body: string; message_id: string}>;
  server: RelayServer;
  store: RelayStore;
  close(): Promise<void>;
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-inbox-stream-durability-"));
  temporaryDirectories.push(directory);
  return directory;
}

function maximumEventId(databasePath: string, projectId: string): number {
  const database = new Database(databasePath, {readonly: true});
  try {
    return Number(
      database
        .prepare("SELECT COALESCE(MAX(event_id), 0) FROM audit_events WHERE project_id = ?")
        .pluck()
        .get(projectId),
    );
  } finally {
    database.close();
  }
}

function assertDatabaseIntegrity(path: string): void {
  const database = new Database(path, {readonly: true});
  try {
    expect(database.pragma("integrity_check", {simple: true})).toBe("ok");
  } finally {
    database.close();
  }
}

async function createFixture(messageCount: number): Promise<DurabilityFixture> {
  const root = makeTemporaryDirectory();
  const projectId = "durability";
  const senderId = "sender";
  const readerId = "reader";
  const relayPaths = createCommonsPaths({COMMONS_HOME: join(root, "relay-home")});
  const clientPaths = createCommonsPaths({COMMONS_HOME: join(root, "client-home")});
  let sequence = 0;
  const store = openRelayStore({
    paths: relayPaths,
    makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
    now: () => new Date("2026-08-09T05:00:00Z"),
    requireUserPrefix: false,
  });
  store.registerAgent({
    project_id: projectId,
    agent_id: senderId,
    runtime: "codex",
    handle: "durability-sender",
  });
  store.registerAgent({
    project_id: projectId,
    agent_id: readerId,
    runtime: "claude-code",
    handle: "durability-reader",
  });
  const sent = Array.from({length: messageCount}, (_, index) => {
    const body = `durable message ${String(index).padStart(4, "0")}`;
    const message = store.sendMessage({
      project_id: projectId,
      sender_agent_id: senderId,
      recipient: "broadcast",
      body,
    });
    return {body, message_id: message.message_id};
  });
  const server = createRelayServer({
    paths: relayPaths,
    store,
    token: "durability-secret",
    eventBatchSize: 73,
    eventPollIntervalMs: 1,
    eventStreamLifetimeMs: 300,
  });
  const listening = await server.listen({host: "127.0.0.1", port: 0});
  const config = createRemoteConfigStore({
    paths: clientPaths,
    environment: {COMMONS_RELAY_TOKEN: "durability-secret"},
  });
  config.add({name: "default", url: listening.url, project: projectId});
  const client = createRelayClient({
    config,
    environment: {},
    eventStreamTimeoutMs: 2_000,
  });

  return {
    address: listening.url,
    client,
    clientPaths,
    projectId,
    readerId,
    relayPaths,
    senderId,
    sent,
    server,
    store,
    close: async () => {
      await client.close();
      await server.close();
      store.close();
    },
  };
}

function duplicateTransport(client: RelayClient): RelayEventTransport {
  return {
    remoteName: client.remoteName,
    resolveProject: (project) => client.resolveProject(project),
    streamEvents: async function* (options) {
      for await (const event of client.streamEvents(options)) {
        yield event;
        yield event;
      }
    },
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("inbox and stream durability", () => {
  it("collects a stable 625-message window through server caps and preserves archive access", async () => {
    const fixture = await createFixture(625);
    const subscriptionStore = openRemoteSubscriptionStore({paths: fixture.clientPaths});
    try {
      const first = fixture.store.fetchInbox(fixture.projectId, fixture.readerId, {limit: 10_000});
      expect(first.messages).toHaveLength(200);
      expect(first.page).toMatchObject({
        requested_limit: 10_000,
        effective_limit: 200,
        server_limit: 200,
        has_more: true,
        window_complete: false,
        truncated: true,
      });

      const appended = fixture.store.sendMessage({
        project_id: fixture.projectId,
        sender_agent_id: fixture.senderId,
        recipient: "broadcast",
        body: "appended after the first page",
      });
      const stableWindow = [...first.messages];
      let cursor = first.page.next_cursor;
      let hasMore = first.page.has_more;
      while (hasMore && cursor) {
        const page = fixture.store.fetchInbox(fixture.projectId, fixture.readerId, {
          cursor,
          limit: 10_000,
        });
        stableWindow.push(...page.messages);
        cursor = page.page.next_cursor;
        hasMore = page.page.has_more;
      }
      expect(stableWindow).toHaveLength(625);
      expect(new Set(stableWindow.map((message) => message.message_id)).size).toBe(625);
      expect(stableWindow.some((message) => message.message_id === appended.message_id)).toBe(false);

      const rawResponse = await fetch(
        `${fixture.address}/v1/inbox?project_id=${fixture.projectId}`
          + `&agent_id=${fixture.readerId}&limit=10000&envelope=true`,
        {headers: {Authorization: "Bearer durability-secret"}},
      );
      expect(rawResponse.status).toBe(200);
      const raw = await rawResponse.json() as {
        messages: unknown[];
        page: Record<string, unknown>;
      };
      expect(raw.messages).toHaveLength(200);
      expect(raw.page).toMatchObject({
        requested_limit: 10_000,
        effective_limit: 200,
        server_limit: 200,
        has_more: true,
        window_complete: false,
      });

      const collected = await fixture.client.inbox(
        fixture.readerId,
        {limit: 626},
        fixture.projectId,
      );
      expect(collected.messages).toHaveLength(626);
      expect(new Set(collected.messages.map((message) => message["message_id"])).size).toBe(626);
      expect(collected.page).toMatchObject({
        requested_limit: 626,
        returned_count: 626,
        server_limit: 200,
        pages_fetched: 4,
        has_more: false,
        window_complete: true,
        truncated: false,
      });

      const oldest = fixture.sent[0]!;
      expect(
        await fixture.client.getMessage(oldest.message_id, fixture.readerId, fixture.projectId),
      ).toMatchObject({message_id: oldest.message_id, body: oldest.body});
      const anchor = fixture.sent[500]!;
      const before = await fixture.client.inbox(
        fixture.readerId,
        {beforeMessageId: anchor.message_id, limit: 3},
        fixture.projectId,
      );
      expect(before.messages.map((message) => message["body"])).toEqual([
        fixture.sent[499]!.body,
        fixture.sent[498]!.body,
        fixture.sent[497]!.body,
      ]);

      const eventId = maximumEventId(fixture.store.path, fixture.projectId);
      const reconciliation = createRemoteReconciliationService({
        client: fixture.client,
        store: subscriptionStore,
        subscriber: fixture.readerId,
        agentId: fixture.readerId,
        project: fixture.projectId,
        inboxPageSize: 200,
        maxInboxMessages: 1_000,
      });
      await reconciliation.reconcile("startup", eventId);
      const snapshot = subscriptionStore.getSnapshot({
        remote: "default",
        project: fixture.projectId,
        subscriber: fixture.readerId,
      });
      expect(snapshot).toMatchObject({event_id: eventId, reason: "startup"});
      const inbox = (snapshot!.state["inbox"] as Record<string, unknown>);
      expect(inbox["messages"]).toHaveLength(626);
      expect(inbox["page"]).toMatchObject({
        pages_fetched: 4,
        returned_count: 626,
        window_complete: true,
        truncated: false,
      });
      expect(fixture.store.integrityCheck()).toBe("ok");
      assertDatabaseIntegrity(subscriptionStore.path);
    } finally {
      subscriptionStore.close();
      await fixture.close();
    }
  }, 30_000);

  it("replays 500+ SSE events across duplicates, reconnect gaps, and cursor repair", async () => {
    const fixture = await createFixture(505);
    const subscriptionStore = openRemoteSubscriptionStore({paths: fixture.clientPaths});
    const scope = {
      remote: "default",
      project: fixture.projectId,
      subscriber: fixture.readerId,
    };
    const cursorStore = createEventCursorStore({paths: fixture.clientPaths});
    const transport = duplicateTransport(fixture.client);
    const baselineEventId = maximumEventId(fixture.store.path, fixture.projectId);
    const appliedIds: number[] = [];
    const lateMessageIds = new Set<string>();
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    let publishedDuringReconnect = false;

    try {
      await runEventSubscriber({
        transport,
        cursorStore,
        subscriber: fixture.readerId,
        project: fixture.projectId,
        signal,
        retryDelaysMs: [0],
        healthyStreamMinimumMs: 0,
        jitter: (value) => value,
        applyEvent: (event) => {
          appliedIds.push(event.event_id);
          const result = subscriptionStore.recordEvent({
            ...scope,
            event,
            received_at: "2026-08-09T05:01:00Z",
          });
          expect(result.inserted).toBe(true);
          const messageId = (event.payload as Record<string, unknown>)["message_id"];
          if (typeof messageId === "string") lateMessageIds.delete(messageId);
          if (publishedDuringReconnect && lateMessageIds.size === 0) controller.abort();
        },
        reconcile: async (reason) => {
          if (reason !== "reconnect" || publishedDuringReconnect) return;
          publishedDuringReconnect = true;
          for (let index = 0; index < 7; index += 1) {
            const message = await fixture.client.sendMessage({
              sender_agent_id: fixture.senderId,
              recipient: "broadcast",
              body: `published while disconnected ${index}`,
            }, fixture.projectId);
            lateMessageIds.add(message.message_id);
          }
        },
      });

      expect(controller.signal.aborted).toBe(true);
      expect(publishedDuringReconnect).toBe(true);
      expect(lateMessageIds.size).toBe(0);
      const finalEventId = maximumEventId(fixture.store.path, fixture.projectId);
      expect(finalEventId).toBe(baselineEventId + 7);
      expect(cursorStore.get("default", fixture.projectId, fixture.readerId)).toBe(finalEventId);
      expect(new Set(appliedIds).size).toBe(appliedIds.length);
      expect(appliedIds.at(-1)).toBe(finalEventId);
      const journal = subscriptionStore.listEvents(scope);
      expect(journal).toHaveLength(finalEventId);
      expect(new Set(journal.map((record) => record.event.event_id)).size).toBe(finalEventId);

      writeFileSync(fixture.clientPaths.eventCursors, "{damaged cursor data\n", {
        encoding: "utf8",
        mode: 0o600,
      });
      const damaged = createEventCursorStore({paths: fixture.clientPaths});
      expect(() => damaged.get("default", fixture.projectId, fixture.readerId)).toThrowError(
        expect.objectContaining({
          code: "invalid_event_cursor_config",
          remediation: "Move the damaged cursor file aside and let Commons reconcile from event 0.",
        }),
      );
      expect(subscriptionStore.listEvents(scope)).toHaveLength(finalEventId);

      renameSync(
        fixture.clientPaths.eventCursors,
        `${fixture.clientPaths.eventCursors}.corrupt`,
      );
      const repaired = createEventCursorStore({paths: fixture.clientPaths});
      expect(repaired.get("default", fixture.projectId, fixture.readerId)).toBe(0);
      const replayController = new AbortController();
      const replaySignal = AbortSignal.any([
        replayController.signal,
        AbortSignal.timeout(15_000),
      ]);
      let replayed = 0;
      await runEventSubscriber({
        transport,
        cursorStore: repaired,
        subscriber: fixture.readerId,
        project: fixture.projectId,
        signal: replaySignal,
        retryDelaysMs: [0],
        healthyStreamMinimumMs: 0,
        jitter: (value) => value,
        applyEvent: (event: RelayEvent) => {
          replayed += 1;
          expect(subscriptionStore.recordEvent({
            ...scope,
            event,
            received_at: "2026-08-09T05:02:00Z",
          })).toEqual({inserted: false, event_id: event.event_id});
          if (event.event_id === finalEventId) replayController.abort();
        },
        reconcile: async () => undefined,
      });
      expect(replayController.signal.aborted).toBe(true);
      expect(replayed).toBe(finalEventId);
      expect(repaired.get("default", fixture.projectId, fixture.readerId)).toBe(finalEventId);
      expect(subscriptionStore.listEvents(scope)).toEqual(journal);

      const invalidCursor = await fetch(
        `${fixture.address}/v1/events?project_id=${fixture.projectId}&after=corrupt`,
        {headers: {Authorization: "Bearer durability-secret"}},
      );
      expect(invalidCursor.status).toBe(400);
      expect(await invalidCursor.json()).toMatchObject({error_code: "invalid_event_cursor"});
      expect(fixture.store.integrityCheck()).toBe("ok");
      assertDatabaseIntegrity(subscriptionStore.path);
    } finally {
      controller.abort();
      subscriptionStore.close();
      await fixture.close();
    }
  }, 60_000);

  it("resets the journal before reconciliation when a restored Relay reuses numeric event ids", async () => {
    const fixture = await createFixture(0);
    const scope = {
      remote: "default",
      project: fixture.projectId,
      subscriber: fixture.readerId,
    };
    const subscriptionStore = openRemoteSubscriptionStore({paths: fixture.clientPaths});
    const cursorStore = createEventCursorStore({paths: fixture.clientPaths});
    const backupPath = join(fixture.relayPaths.relay, "backups", "before-divergence.db");
    let replacementStore: RelayStore | null = null;
    let replacementServer: RelayServer | null = null;
    let replacementClient: RelayClient | null = null;
    try {
      subscriptionStore.upsertTarget({...scope, agent_id: fixture.readerId});
      await fixture.store.backup(backupPath);
      const originalMessage = await fixture.client.sendMessage({
        sender_agent_id: fixture.senderId,
        recipient: "broadcast",
        body: "original branch after backup",
      }, fixture.projectId);
      const firstController = new AbortController();
      await runRemoteSubscription({
        client: fixture.client,
        cursorStore,
        store: subscriptionStore,
        subscriber: fixture.readerId,
        agentId: fixture.readerId,
        project: fixture.projectId,
        signal: AbortSignal.any([firstController.signal, AbortSignal.timeout(10_000)]),
        retryDelaysMs: [0],
        healthyStreamMinimumMs: 0,
        jitter: () => 0,
        onReconciled: (snapshot) => {
          if (snapshot.reason === "event" && snapshot.event_id >= 3) firstController.abort();
        },
      });
      const originalCheckpoint = cursorStore.getCheckpoint(
        "default",
        fixture.projectId,
        fixture.readerId,
      );
      expect(originalCheckpoint).toMatchObject({
        event_id: 3,
        stream_id: expect.stringMatching(/^stream_[0-9a-f]{32}$/u),
        event_hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
      expect(subscriptionStore.listEvents(scope).at(-1)?.event.payload).toMatchObject({
        message_id: originalMessage.message_id,
      });

      const port = Number(new URL(fixture.address).port);
      await fixture.client.close();
      await fixture.server.close();
      fixture.store.close();
      for (const candidate of [
        fixture.relayPaths.relayDatabase,
        `${fixture.relayPaths.relayDatabase}-wal`,
        `${fixture.relayPaths.relayDatabase}-shm`,
      ]) {
        rmSync(candidate, {force: true});
      }
      copyFileSync(backupPath, fixture.relayPaths.relayDatabase);
      replacementStore = openRelayStore({
        paths: fixture.relayPaths,
        now: () => new Date("2026-08-09T05:10:00Z"),
        requireUserPrefix: false,
      });
      replacementServer = createRelayServer({
        paths: fixture.relayPaths,
        store: replacementStore,
        token: "durability-secret",
        eventBatchSize: 73,
        eventPollIntervalMs: 1,
        eventStreamLifetimeMs: 300,
      });
      await replacementServer.listen({host: "127.0.0.1", port});
      const replacementConfig = createRemoteConfigStore({
        paths: fixture.clientPaths,
        environment: {COMMONS_RELAY_TOKEN: "durability-secret"},
      });
      replacementClient = createRelayClient({
        config: replacementConfig,
        environment: {},
        eventStreamTimeoutMs: 2_000,
      });
      const replacementMessage = await replacementClient.sendMessage({
        sender_agent_id: fixture.senderId,
        recipient: "broadcast",
        body: "replacement branch after restore",
      }, fixture.projectId);
      expect(maximumEventId(replacementStore.path, fixture.projectId)).toBe(3);

      const reconciliationOrder: Array<{reason: string; event_id: number}> = [];
      const replayController = new AbortController();
      await runRemoteSubscription({
        client: replacementClient,
        cursorStore,
        store: subscriptionStore,
        subscriber: fixture.readerId,
        agentId: fixture.readerId,
        project: fixture.projectId,
        signal: AbortSignal.any([replayController.signal, AbortSignal.timeout(10_000)]),
        retryDelaysMs: [0],
        healthyStreamMinimumMs: 0,
        jitter: () => 0,
        onReconciled: (snapshot) => {
          reconciliationOrder.push({reason: snapshot.reason, event_id: snapshot.event_id});
          if (snapshot.reason === "event" && snapshot.event_id === 3) replayController.abort();
        },
      });

      expect(reconciliationOrder[0]).toEqual({reason: "startup", event_id: 0});
      const replayed = subscriptionStore.listEvents(scope);
      expect(replayed.map((record) => record.event.event_id)).toEqual([1, 2, 3]);
      expect(replayed.at(-1)?.event.payload).toMatchObject({
        message_id: replacementMessage.message_id,
      });
      expect(replayed.some(
        (record) =>
          (record.event.payload as Record<string, unknown>)["message_id"]
            === originalMessage.message_id,
      )).toBe(false);
      expect(subscriptionStore.getTarget(scope)).toMatchObject({
        agent_id: fixture.readerId,
        enabled: true,
      });
      const replacementCheckpoint = cursorStore.getCheckpoint(
        "default",
        fixture.projectId,
        fixture.readerId,
      );
      expect(replacementCheckpoint).toMatchObject({
        event_id: 3,
        stream_id: originalCheckpoint.stream_id,
        event_hash: expect.stringMatching(/^[0-9a-f]{64}$/u),
      });
      expect(replacementCheckpoint.event_hash).not.toBe(originalCheckpoint.event_hash);
      expect(subscriptionStore.getSnapshot(scope)).toMatchObject({event_id: 3, reason: "event"});
      expect(replacementStore.integrityCheck()).toBe("ok");
      assertDatabaseIntegrity(subscriptionStore.path);
    } finally {
      await replacementClient?.close();
      await replacementServer?.close();
      replacementStore?.close();
      subscriptionStore.close();
      await fixture.close();
    }
  }, 30_000);
});
