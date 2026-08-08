import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  createRemoteReconciliationService,
  runRemoteSubscription,
  type RelayClient,
  type RelayEventTransport,
} from "../src/client/index.js";
import {createCommonsPaths, createEventCursorStore} from "../src/config/index.js";
import {openRemoteSubscriptionStore} from "../src/storage/index.js";

const directories: string[] = [];

function message(messageId: string, sequence: number) {
  return {
    message_id: messageId,
    message_sequence: sequence,
    acknowledged_by_agent: false,
    project_id: "platform",
    thread_id: "thread_1",
    sender_agent_id: "agent_writer",
    recipient_agent_id: "agent_reader",
    message_type: "status",
    audience_policy: "direct",
    body: messageId,
    acked_at: null,
    created_at: "2026-08-07T09:30:00Z",
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, {recursive: true, force: true});
});

describe("remote reconciliation service", () => {
  it("composes journal, cursor, and reconciliation in the durable subscriber order", async () => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-subscription-composed-"));
    directories.push(directory);
    const paths = createCommonsPaths({COMMONS_HOME: directory});
    const store = openRemoteSubscriptionStore({paths});
    const controller = new AbortController();
    const event = {
      event_id: 1,
      project_id: "platform",
      event_type: "message.sent",
      actor_agent_id: "agent_writer",
      resource_id: "msg_1",
      payload: {message_id: "msg_1"},
      created_at: "2026-08-07T09:30:00Z",
    } as const;
    let reconciliationCount = 0;
    const client = {
      remoteName: "default",
      resolveProject: () => "platform",
      status: vi.fn().mockResolvedValue({ok: true}),
      listAgents: vi.fn().mockResolvedValue([]),
      inbox: vi.fn().mockImplementation(async () => {
        reconciliationCount += 1;
        if (reconciliationCount === 2) queueMicrotask(() => controller.abort());
        return {
          messages: [],
          page: {
            requested_limit: 200,
            returned_count: 0,
            server_limit: 200,
            pages_fetched: 1,
            has_more: false,
            window_complete: true,
            truncated: false,
            next_cursor: null,
            completeness: "complete_empty",
            legacy_response: false,
          },
        };
      }),
      listTasks: vi.fn().mockResolvedValue([]),
      listLeases: vi.fn().mockResolvedValue([]),
    } as unknown as RelayClient;
    const transport: RelayEventTransport = {
      remoteName: "default",
      resolveProject: () => "platform",
      streamEvents: async function* () {
        yield event;
      },
    };
    const cursorStore = createEventCursorStore({paths});
    try {
      await runRemoteSubscription({
        client,
        transport,
        cursorStore,
        store,
        subscriber: "agent_reader",
        agentId: "agent_reader",
        signal: controller.signal,
        retryDelaysMs: [0],
        healthyStreamMinimumMs: 0,
        jitter: () => 0,
        now: () => new Date("2026-08-07T09:30:05Z"),
      });
      const scope = {remote: "default", project: "platform", subscriber: "agent_reader"};
      expect(store.listEvents(scope).map((record) => record.event.event_id)).toEqual([1]);
      expect(cursorStore.get("default", "platform", "agent_reader")).toBe(1);
      expect(store.getSnapshot(scope)).toEqual(expect.objectContaining({
        event_id: 1,
        reason: "event",
      }));
    } finally {
      store.close();
    }
  });

  it("journals events and persists an explicit bounded durable-state snapshot", async () => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-reconciliation-"));
    directories.push(directory);
    const paths = createCommonsPaths({COMMONS_HOME: directory});
    const store = openRemoteSubscriptionStore({paths});
    const inbox = vi
      .fn<RelayClient["inbox"]>()
      .mockResolvedValueOnce({
        messages: [message("msg_3", 3), message("msg_2", 2)],
        page: {
          requested_limit: 2,
          returned_count: 2,
          server_limit: 200,
          pages_fetched: 1,
          has_more: true,
          window_complete: false,
          truncated: true,
          next_cursor: "page-2",
          completeness: "partial",
          legacy_response: false,
        },
      })
      .mockResolvedValueOnce({
        messages: [message("msg_1", 1)],
        page: {
          requested_limit: 2,
          returned_count: 1,
          server_limit: 200,
          pages_fetched: 1,
          has_more: false,
          window_complete: true,
          truncated: false,
          next_cursor: null,
          completeness: "complete",
          legacy_response: false,
        },
      });
    const client = {
      remoteName: "default",
      resolveProject: () => "platform",
      status: vi.fn().mockResolvedValue({ok: true, project: "platform"}),
      listAgents: vi.fn().mockResolvedValue([{agent_id: "agent_reader"}]),
      inbox,
      listTasks: vi.fn().mockResolvedValue([{task_id: "task_1"}, {task_id: "task_2"}]),
      listLeases: vi.fn().mockResolvedValue([{lease_id: "lease_1"}]),
    } as unknown as RelayClient;
    const service = createRemoteReconciliationService({
      client,
      store,
      subscriber: "agent_reader",
      agentId: "agent_reader",
      inboxPageSize: 2,
      maxInboxMessages: 4,
      taskLimit: 2,
      now: () => new Date("2026-08-07T09:30:05Z"),
    });
    const event = {
      event_id: 3,
      project_id: "platform",
      event_type: "message.sent",
      actor_agent_id: "agent_writer",
      resource_id: "msg_3",
      payload: {message_id: "msg_3"},
      created_at: "2026-08-07T09:30:00Z",
    } as const;
    try {
      service.applyEvent(event);
      await service.reconcile("event", 3);
      expect(inbox).toHaveBeenNthCalledWith(
        1,
        "agent_reader",
        {unreadOnly: true, limit: 2, cursor: null},
        "platform",
      );
      expect(inbox).toHaveBeenNthCalledWith(
        2,
        "agent_reader",
        {unreadOnly: true, limit: 2, cursor: "page-2"},
        "platform",
      );
      expect(store.listEvents({
        remote: "default",
        project: "platform",
        subscriber: "agent_reader",
      })).toHaveLength(1);
      expect(store.getSnapshot({
        remote: "default",
        project: "platform",
        subscriber: "agent_reader",
      })).toEqual(expect.objectContaining({
        event_id: 3,
        reason: "event",
        state: expect.objectContaining({
          inbox: expect.objectContaining({
            messages: [message("msg_3", 3), message("msg_2", 2), message("msg_1", 1)],
            page: expect.objectContaining({window_complete: true, truncated: false}),
          }),
          tasks: {
            items: [{task_id: "task_1"}, {task_id: "task_2"}],
            requested_limit: 2,
            window_complete: false,
          },
        }),
      }));
    } finally {
      store.close();
    }
  });

  it("records an explicit continuation when the inbox safety bound is reached", async () => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-reconciliation-bound-"));
    directories.push(directory);
    const store = openRemoteSubscriptionStore({
      paths: createCommonsPaths({COMMONS_HOME: directory}),
    });
    const client = {
      remoteName: "default",
      resolveProject: () => "platform",
      status: vi.fn().mockResolvedValue({ok: true}),
      listAgents: vi.fn().mockResolvedValue([]),
      inbox: vi.fn().mockResolvedValue({
        messages: [message("msg_2", 2), message("msg_1", 1)],
        page: {
          requested_limit: 2,
          returned_count: 2,
          server_limit: 200,
          pages_fetched: 1,
          has_more: true,
          window_complete: false,
          truncated: true,
          next_cursor: "continue-here",
          completeness: "partial",
          legacy_response: false,
        },
      }),
      listTasks: vi.fn().mockResolvedValue([]),
      listLeases: vi.fn().mockResolvedValue([]),
    } as unknown as RelayClient;
    const service = createRemoteReconciliationService({
      client,
      store,
      subscriber: "agent_reader",
      agentId: "agent_reader",
      inboxPageSize: 2,
      maxInboxMessages: 2,
      now: () => new Date("2026-08-07T09:30:05Z"),
    });
    try {
      await service.reconcile("startup", 0);
      const snapshot = store.getSnapshot({
        remote: "default",
        project: "platform",
        subscriber: "agent_reader",
      });
      expect(snapshot?.state["inbox"]).toEqual(expect.objectContaining({
        page: expect.objectContaining({
          completeness: "bounded_partial",
          next_cursor: "continue-here",
          truncated: true,
          window_complete: false,
        }),
      }));
    } finally {
      store.close();
    }
  });

  it("rejects a malformed Relay message before replacing the durable snapshot", async () => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-reconciliation-invalid-"));
    directories.push(directory);
    const store = openRemoteSubscriptionStore({
      paths: createCommonsPaths({COMMONS_HOME: directory}),
    });
    const scope = {remote: "default", project: "platform", subscriber: "agent_reader"};
    store.saveSnapshot({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      reason: "startup",
      state: {inbox: {messages: [message("msg_existing", 1)]}},
      reconciled_at: "2026-08-07T09:30:01Z",
    });
    const onReconciled = vi.fn();
    const client = {
      remoteName: "default",
      resolveProject: () => "platform",
      status: vi.fn().mockResolvedValue({ok: true}),
      listAgents: vi.fn().mockResolvedValue([]),
      inbox: vi.fn().mockResolvedValue({
        messages: [{...message("msg_invalid", 2), message_id: null}],
        page: {
          requested_limit: 200,
          returned_count: 1,
          server_limit: 200,
          pages_fetched: 1,
          has_more: false,
          window_complete: true,
          truncated: false,
          next_cursor: null,
          completeness: "complete",
          legacy_response: false,
        },
      }),
      listTasks: vi.fn().mockResolvedValue([]),
      listLeases: vi.fn().mockResolvedValue([]),
    } as unknown as RelayClient;
    const service = createRemoteReconciliationService({
      client,
      store,
      subscriber: scope.subscriber,
      agentId: "agent_reader",
      onReconciled,
    });
    try {
      await expect(service.reconcile("event", 2)).rejects.toMatchObject({
        code: "remote_inbox_invalid_message",
      });
      expect(onReconciled).not.toHaveBeenCalled();
      expect(store.getSnapshot(scope)).toMatchObject({
        event_id: 1,
        state: {inbox: {messages: [expect.objectContaining({message_id: "msg_existing"})]}},
      });
    } finally {
      store.close();
    }
  });

  it.each([
    ["synchronous", () => {
      throw new Error("sync wake callback failed");
    }],
    ["asynchronous", async () => {
      await Promise.resolve();
      throw new Error("async wake callback failed");
    }],
  ] as const)("propagates a %s reconciliation callback failure", async (_label, callback) => {
    const directory = mkdtempSync(join(tmpdir(), "commons-remote-reconciliation-callback-"));
    directories.push(directory);
    const store = openRemoteSubscriptionStore({
      paths: createCommonsPaths({COMMONS_HOME: directory}),
    });
    const client = {
      remoteName: "default",
      resolveProject: () => "platform",
      status: vi.fn().mockResolvedValue({ok: true}),
      listAgents: vi.fn().mockResolvedValue([]),
      inbox: vi.fn().mockResolvedValue({
        messages: [],
        page: {
          requested_limit: 200,
          returned_count: 0,
          server_limit: 200,
          pages_fetched: 1,
          has_more: false,
          window_complete: true,
          truncated: false,
          next_cursor: null,
          completeness: "complete_empty",
          legacy_response: false,
        },
      }),
      listTasks: vi.fn().mockResolvedValue([]),
      listLeases: vi.fn().mockResolvedValue([]),
    } as unknown as RelayClient;
    const service = createRemoteReconciliationService({
      client,
      store,
      subscriber: "agent_reader",
      agentId: "agent_reader",
      onReconciled: callback,
    });
    try {
      await expect(service.reconcile("startup", 7)).rejects.toThrow("wake callback failed");
      expect(store.getSnapshot({
        remote: "default",
        project: "platform",
        subscriber: "agent_reader",
      })).toMatchObject({event_id: 7});
    } finally {
      store.close();
    }
  });
});
