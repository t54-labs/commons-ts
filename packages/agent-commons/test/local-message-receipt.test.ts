import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-message-receipt-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local message audience and receipts", () => {
  it("freezes active broadcast recipients and acknowledges each Agent independently", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    let identifier = 0;
    const store = openLocalStore({
      paths,
      now: () => new Date("2026-08-06T06:30:00Z"),
      makeId: (prefix) => `${prefix}_${String(++identifier).padStart(16, "0")}`,
    });
    const database = new Database(paths.localDatabase);
    const insertAgent = database.prepare(
      `INSERT INTO agents(
         agent_id, runtime, status, registered_at, heartbeat_at, stale_after_seconds
       ) VALUES(?, 'codex', ?, ?, ?, ?)`,
    );
    for (const [agentId, status, registeredAt, heartbeatAt, staleAfter] of [
      ["sender", "online", "2026-08-06T06:00:00Z", "2026-08-06T06:30:00Z", 90],
      ["active_a", "online", "2026-08-06T06:00:00Z", "2026-08-06T06:29:59Z", 90],
      ["active_b", "busy", "2026-08-06T06:00:00Z", "2026-08-06T06:29:00Z", 90],
      ["offline", "offline", "2026-08-06T06:00:00Z", "2026-08-06T06:30:00Z", 90],
      ["stale", "online", "2026-08-06T06:00:00Z", "2026-08-06T06:28:29Z", 90],
    ] as const) {
      insertAgent.run(agentId, status, registeredAt, heartbeatAt, staleAfter);
    }
    database.close();

    const broadcast = store.sendMessage({
      senderAgentId: "sender",
      recipientAgentId: null,
      body: "coordinate staging",
      messageType: "broadcast",
    });
    const lateDatabase = new Database(paths.localDatabase);
    lateDatabase
      .prepare(
        `INSERT INTO agents(
           agent_id, runtime, status, registered_at, heartbeat_at, stale_after_seconds
         ) VALUES('late', 'codex', 'online', ?, ?, 90)`,
      )
      .run("2026-08-06T06:30:01Z", "2026-08-06T06:30:01Z");
    lateDatabase.close();

    for (const agentId of ["offline", "stale", "sender", "late"]) {
      expect(store.fetchInbox(agentId, {limit: 50}).messages).toEqual([]);
    }
    for (const agentId of ["active_a", "active_b"]) {
      expect(store.fetchInbox(agentId, {limit: 50}).messages).toEqual([
        expect.objectContaining({
          message_id: broadcast.message.message_id,
          audience_policy: "active_agents_at_send",
          acknowledged_by_agent: false,
        }),
      ]);
    }
    expect(store.getMessageArchive(broadcast.message.message_id)).toMatchObject({
      receipt_summary: {
        audience_policy: "active_agents_at_send",
        eligible_agent_count: 2,
        acked_count: 0,
        all_acked: false,
      },
    });

    expect(store.ackMessage(broadcast.message.message_id, "active_a")).toMatchObject({
      newly_acked: true,
    });
    expect(store.ackMessage(broadcast.message.message_id, "active_a")).toMatchObject({
      newly_acked: false,
    });
    expect(store.fetchInbox("active_a", {unreadOnly: true}).messages).toEqual([]);
    expect(store.fetchInbox("active_b", {unreadOnly: true}).messages).toHaveLength(1);
    expect(store.getMessage(broadcast.message.message_id).acked_at).toBeNull();
    expect(store.getMessageArchive(broadcast.message.message_id).receipt_summary).toMatchObject({
      acked_count: 1,
      all_acked: false,
    });

    expect(() => store.ackMessage(broadcast.message.message_id, "offline")).toThrowError(
      expect.objectContaining({code: "message_recipient_mismatch", source: "commons-policy"}),
    );
    store.ackMessage(broadcast.message.message_id, "active_b");
    expect(store.getMessage(broadcast.message.message_id).acked_at).toBeTypeOf("string");
    expect(store.getMessageArchive(broadcast.message.message_id).receipt_summary).toMatchObject({
      acked_count: 2,
      all_acked: true,
    });

    const direct = store.sendMessage({
      senderAgentId: "sender",
      recipientAgentId: "offline",
      body: "durable handoff",
    });
    expect(store.fetchInbox("offline", {limit: 50}).messages).toEqual([
      expect.objectContaining({
        message_id: direct.message.message_id,
        audience_policy: "direct_recipient",
      }),
    ]);
    store.ackMessage(direct.message.message_id, "offline");
    expect(store.getMessageArchive(direct.message.message_id).receipt_summary).toMatchObject({
      eligible_agent_count: 1,
      acked_count: 1,
      all_acked: true,
    });
    store.close();
  });
});
