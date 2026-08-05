import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-message-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay durable messages", () => {
  it("freezes a broadcast audience to active Agents at send time", () => {
    const root = makeTemporaryDirectory();
    const now = new Date("2026-08-05T22:15:00Z");
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => now,
      requireUserPrefix: false,
    });
    for (const agentId of ["sender", "active", "offline", "stale"]) {
      store.registerAgent({project_id: "audience", agent_id: agentId, runtime: "codex"});
    }
    store.heartbeatAgent({project_id: "audience", agent_id: "offline", status: "offline"});
    const database = new Database(store.path);
    database
      .prepare("UPDATE agents SET heartbeat_at = ? WHERE project_id = ? AND agent_id = ?")
      .run("2026-08-05T21:44:59Z", "audience", "stale");
    database.close();

    const message = store.sendMessage({
      project_id: "audience",
      sender_agent_id: "sender",
      recipient: "broadcast",
      body: "PLAN: coordinate staging",
    });
    const archived = store.getMessage("audience", message.message_id, "sender");
    expect(archived).toMatchObject({
      audience_policy: "active_agents_at_send",
      receipt_summary: {
        audience_policy: "active_agents_at_send",
        eligible_agent_count: 1,
        acked_count: 0,
        all_acked: false,
      },
    });
    expect(store.fetchInbox("audience", "active").messages).toHaveLength(1);
    expect(store.fetchInbox("audience", "offline").messages).toEqual([]);
    expect(store.fetchInbox("audience", "stale").messages).toEqual([]);

    store.registerAgent({project_id: "audience", agent_id: "late", runtime: "claude-code"});
    expect(store.fetchInbox("audience", "late").messages).toEqual([]);
    expect(store.ackMessage(message.message_id, "active", "audience")).toMatchObject({
      newly_acked: true,
    });
    expect(
      store.getMessage("audience", message.message_id, "sender").receipt_summary,
    ).toMatchObject({acked_count: 1, all_acked: true});
    store.close();
  });

  it("paginates beyond the server cap and keeps per-Agent receipts and archive lookup", () => {
    const root = makeTemporaryDirectory();
    let id = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-05T22:20:00Z"),
      makeId: (prefix) => `${prefix}_${String(++id).padStart(16, "0")}`,
      requireUserPrefix: false,
    });
    for (const [agentId, runtime] of [
      ["sender", "codex"],
      ["reader_a", "codex"],
      ["reader_b", "claude-code"],
    ] as const) {
      store.registerAgent({project_id: "paging", agent_id: agentId, runtime});
    }
    const sent = Array.from({length: 205}, (_, index) =>
      store.sendMessage({
        project_id: "paging",
        sender_agent_id: "sender",
        recipient: "broadcast",
        body: `message ${String(index).padStart(3, "0")}`,
      }),
    );

    const first = store.fetchInbox("paging", "reader_a", {limit: 500});
    expect(first.messages).toHaveLength(200);
    expect(first.page).toMatchObject({
      requested_limit: 500,
      effective_limit: 200,
      server_limit: 200,
      returned_count: 200,
      has_more: true,
      window_complete: false,
      truncated: true,
    });
    expect(first.page.next_cursor).toBeTypeOf("string");

    const appended = store.sendMessage({
      project_id: "paging",
      sender_agent_id: "sender",
      recipient: "broadcast",
      body: "newer than the paginated window",
    });
    const second = store.fetchInbox("paging", "reader_a", {
      limit: 500,
      cursor: first.page.next_cursor,
    });
    expect(second.messages).toHaveLength(5);
    expect(second.page).toMatchObject({has_more: false, window_complete: true});
    const allIds = new Set([...first.messages, ...second.messages].map((item) => item.message_id));
    expect(allIds.size).toBe(205);
    expect(allIds.has(appended.message_id)).toBe(false);

    const target = sent.at(-1)!;
    expect(store.ackMessage(target.message_id, "reader_a", "paging")).toMatchObject({
      newly_acked: true,
    });
    expect(store.ackMessage(target.message_id, "reader_a", "paging")).toMatchObject({
      newly_acked: false,
    });
    expect(
      store.fetchInbox("paging", "reader_a", {unreadOnly: true, limit: 500}).messages,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({message_id: target.message_id})]));
    expect(
      store.fetchInbox("paging", "reader_b", {unreadOnly: true, limit: 500}).messages,
    ).toEqual(expect.arrayContaining([expect.objectContaining({message_id: target.message_id})]));
    expect(store.getMessage("paging", target.message_id, "reader_a")).toMatchObject({
      message_id: target.message_id,
      receipt_summary: {acked_count: 1, all_acked: false},
    });
    expect(
      store.fetchInbox("paging", "reader_a", {beforeMessageId: target.message_id}).messages[0],
    ).toMatchObject({body: "message 203"});
    store.close();
  });

  it("keeps direct delivery durable and rejects invalid access and cursors", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-05T22:25:00Z"),
      requireUserPrefix: false,
    });
    for (const agentId of ["sender", "offline", "outsider"]) {
      store.registerAgent({project_id: "direct", agent_id: agentId, runtime: "codex"});
    }
    store.heartbeatAgent({project_id: "direct", agent_id: "offline", status: "offline"});
    const message = store.sendMessage({
      project_id: "direct",
      sender_agent_id: "sender",
      recipient: "offline",
      body: "durable handoff",
    });

    expect(message).toMatchObject({
      recipient_agent_id: "offline",
      audience_policy: "direct_recipient",
    });
    expect(store.fetchInbox("direct", "offline").messages).toEqual([
      expect.objectContaining({message_id: message.message_id, body: "durable handoff"}),
    ]);
    expect(store.getMessage("direct", message.message_id, "sender")).toMatchObject({
      message_id: message.message_id,
    });
    expect(() => store.getMessage("direct", message.message_id, "outsider")).toThrowError(
      expect.objectContaining({code: "message_access_denied"}),
    );
    expect(() => store.ackMessage(message.message_id, "outsider", "direct")).toThrowError(
      expect.objectContaining({code: "message_recipient_mismatch"}),
    );
    expect(() => store.ackMessage(message.message_id, null, "direct")).toThrowError(
      expect.objectContaining({code: "ack_agent_required"}),
    );
    expect(() => store.fetchInbox("direct", "offline", {cursor: "not-a-cursor"})).toThrowError(
      expect.objectContaining({code: "invalid_cursor"}),
    );
    expect(() =>
      store.fetchInbox("direct", "offline", {
        cursor: "not-a-cursor",
        beforeMessageId: message.message_id,
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_pagination"}));
    expect(() =>
      store.fetchInbox("direct", "offline", {beforeMessageId: "msg_missing"}),
    ).toThrowError(expect.objectContaining({code: "message_not_found"}));
    store.close();
  });
});
