import {existsSync, mkdtempSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {CommonsError} from "../src/contracts/index.js";
import {
  openRemoteSubscriptionStore,
  REMOTE_SUBSCRIPTION_SCHEMA_VERSION,
} from "../src/storage/index.js";

const directories: string[] = [];

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-subscription-store-"));
  directories.push(directory);
  const paths = createCommonsPaths({COMMONS_HOME: directory});
  const store = openRemoteSubscriptionStore({paths});
  const scope = {remote: "default", project: "platform", subscriber: "agent_reader"};
  const event = {
    event_id: 7,
    project_id: "platform",
    event_type: "message.sent",
    actor_agent_id: "agent_writer",
    actor_handle: "sergio-writer",
    actor_runtime: "codex",
    resource_id: "msg_7",
    payload: {message_id: "msg_7", body: "ready"},
    created_at: "2026-08-07T09:30:00Z",
  } as const;
  return {paths, store, scope, event};
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, {recursive: true, force: true});
});

describe("remote subscription store", () => {
  it("atomically registers, updates, disables, and removes supervised targets", () => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-subscription-targets-"));
    directories.push(directory);
    const paths = createCommonsPaths({COMMONS_HOME: directory});
    const timestamps = [
      new Date("2026-08-07T09:31:00Z"),
      new Date("2026-08-07T09:31:00Z"),
    ];
    const store = openRemoteSubscriptionStore({paths, now: () => timestamps.shift()!});
    const scope = {remote: "default", project: "platform", subscriber: "agent_reader"};
    try {
      expect(store.schemaVersion()).toBe(1);
      expect(store.upsertTarget({...scope, agent_id: "agent_reader"})).toEqual({
        ...scope,
        agent_id: "agent_reader",
        enabled: true,
        updated_at: "2026-08-07T09:31:00Z",
      });
      expect(store.listTargets(true)).toHaveLength(1);
      expect(store.getTarget(scope)).toEqual(expect.objectContaining({
        ...scope,
        agent_id: "agent_reader",
        enabled: true,
      }));
      expect(store.getAgentBinding(scope)).toBe("agent_reader");
      expect(() => store.upsertTarget({...scope, agent_id: "agent_reader_2"}))
        .toThrowError(expect.objectContaining({code: "remote_subscription_subscriber_rebound"}));
      expect(store.upsertTarget({...scope, agent_id: "agent_reader", enabled: false})).toEqual({
        ...scope,
        agent_id: "agent_reader",
        enabled: false,
        updated_at: "2026-08-07T09:31:01Z",
      });
      expect(store.listTargets(true)).toEqual([]);
      expect(store.listTargets()).toEqual([
        expect.objectContaining({...scope, agent_id: "agent_reader", enabled: false}),
      ]);
      expect(store.removeTarget(scope)).toBe(true);
      expect(store.removeTarget(scope)).toBe(false);
      expect(store.getTarget(scope)).toBeNull();
      expect(store.listTargets()).toEqual([]);
    } finally {
      store.close();
    }
  });

  it("does not rerun migrations when the complete current schema is reopened", () => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-subscription-current-schema-"));
    directories.push(directory);
    const paths = createCommonsPaths({COMMONS_HOME: directory});
    openRemoteSubscriptionStore({paths}).close();

    const reopened = openRemoteSubscriptionStore({
      paths,
      migrationFaultInjector: () => {
        throw new Error("current remote subscription schema must not migrate");
      },
    });
    expect(reopened.schemaVersion()).toBe(REMOTE_SUBSCRIPTION_SCHEMA_VERSION);
    reopened.close();
  });

  it("rejects a snapshot from a different Agent without replacing durable evidence", () => {
    const {store, scope} = fixture();
    try {
      store.upsertTarget({...scope, agent_id: "agent_reader"});
      store.saveSnapshot({
        ...scope,
        agent_id: "agent_reader",
        event_id: 7,
        reason: "startup",
        state: {inbox: {messages: [{message_id: "msg_7"}]}},
        reconciled_at: "2026-08-07T09:30:03Z",
      });
      expect(() => store.saveSnapshot({
        ...scope,
        agent_id: "agent_other",
        event_id: 8,
        reason: "event",
        state: {inbox: {messages: []}},
        reconciled_at: "2026-08-07T09:30:04Z",
      })).toThrowError(expect.objectContaining({code: "remote_subscription_subscriber_rebound"}));
      expect(store.getSnapshot(scope)).toMatchObject({
        agent_id: "agent_reader",
        event_id: 7,
        state: {inbox: {messages: [{message_id: "msg_7"}]}},
      });
      expect(store.removeTarget(scope)).toBe(true);
      expect(store.getAgentBinding(scope)).toBe("agent_reader");
      expect(() => store.upsertTarget({...scope, agent_id: "agent_other"}))
        .toThrowError(expect.objectContaining({code: "remote_subscription_subscriber_rebound"}));
    } finally {
      store.close();
    }
  });

  it("persists idempotent events and monotonic reconciliation snapshots privately", () => {
    const {paths, store, scope, event} = fixture();
    try {
      expect(
        store.recordEvent({...scope, event, received_at: "2026-08-07T09:30:01Z"}),
      ).toEqual({inserted: true, event_id: 7});
      expect(
        store.recordEvent({...scope, event, received_at: "2026-08-07T09:30:02Z"}),
      ).toEqual({inserted: false, event_id: 7});
      expect(store.listEvents(scope)).toEqual([
        {...scope, event, received_at: "2026-08-07T09:30:01Z"},
      ]);

      store.saveSnapshot({
        ...scope,
        agent_id: "agent_reader",
        event_id: 7,
        reason: "event",
        state: {inbox: {messages: [{message_id: "msg_7"}]}},
        reconciled_at: "2026-08-07T09:30:03Z",
      });
      expect(store.getSnapshot(scope)).toEqual({
        ...scope,
        agent_id: "agent_reader",
        event_id: 7,
        reason: "event",
        state: {inbox: {messages: [{message_id: "msg_7"}]}},
        reconciled_at: "2026-08-07T09:30:03Z",
      });
      expect(statSync(paths.remoteSubscriptionDatabase).mode & 0o777).toBe(0o600);
      for (const suffix of ["-wal", "-shm"]) {
        const sidecar = `${paths.remoteSubscriptionDatabase}${suffix}`;
        if (existsSync(sidecar)) expect(statSync(sidecar).mode & 0o777).toBe(0o600);
      }

      store.saveSnapshot({
        ...scope,
        agent_id: "agent_reader",
        event_id: 6,
        reason: "reconnect",
        state: {recovered_after_cursor_loss: true},
        reconciled_at: "2026-08-07T09:30:04Z",
      });
      expect(store.getSnapshot(scope)).toEqual(expect.objectContaining({
        event_id: 7,
        reason: "reconnect",
        state: {recovered_after_cursor_loss: true},
      }));
    } finally {
      store.close();
    }
  });

  it("clears a divergent stream journal and snapshot without deleting the Agent target", () => {
    const {store, scope, event} = fixture();
    try {
      store.upsertTarget({...scope, agent_id: "agent_reader"});
      store.recordEvent({...scope, event, received_at: "2026-08-07T09:30:01Z"});
      store.saveSnapshot({
        ...scope,
        agent_id: "agent_reader",
        event_id: event.event_id,
        reason: "event",
        state: {status: {ok: true}},
        reconciled_at: "2026-08-07T09:30:02Z",
      });

      expect(store.resetStream(scope)).toEqual({events_deleted: 1, snapshots_deleted: 1});
      expect(store.listEvents(scope)).toEqual([]);
      expect(store.getSnapshot(scope)).toBeNull();
      expect(store.getTarget(scope)).toEqual(expect.objectContaining({
        ...scope,
        agent_id: "agent_reader",
        enabled: true,
      }));
      expect(store.getAgentBinding(scope)).toBe("agent_reader");
      expect(store.resetStream(scope)).toEqual({events_deleted: 0, snapshots_deleted: 0});
    } finally {
      store.close();
    }
  });

  it("rejects cross-Project and conflicting event replays", () => {
    const {store, scope, event} = fixture();
    try {
      expect(() =>
        store.recordEvent({
          ...scope,
          event: {...event, project_id: "other"},
          received_at: "2026-08-07T09:30:01Z",
        }),
      ).toThrowError(expect.objectContaining({code: "remote_subscription_project_mismatch"}));
      store.recordEvent({...scope, event, received_at: "2026-08-07T09:30:01Z"});
      expect(() =>
        store.recordEvent({
          ...scope,
          event: {...event, payload: {message_id: "msg_7", body: "changed"}},
          received_at: "2026-08-07T09:30:02Z",
        }),
      ).toThrowError(expect.objectContaining<Partial<CommonsError>>({code: "remote_event_conflict"}));
    } finally {
      store.close();
    }
  });
});
