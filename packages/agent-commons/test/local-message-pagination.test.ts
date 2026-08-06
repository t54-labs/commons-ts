import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-message-page-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local message pagination", () => {
  it("reports a complete cursor window without silently truncating the inbox", () => {
    const root = makeTemporaryDirectory();
    let idSequence = 0;
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T06:05:00Z"),
      makeId: (prefix) => `${prefix}_${String(++idSequence).padStart(16, "0")}`,
    });
    for (let index = 1; index <= 205; index += 1) {
      store.sendMessage({body: `message-${index}`, recipientAgentId: "agent_reader"});
    }

    const first = store.fetchInbox("agent_reader", {limit: 500});
    expect(first.messages).toHaveLength(200);
    expect(first.messages[0]).toMatchObject({body: "message-205", message_sequence: 205});
    expect(first.messages.at(-1)).toMatchObject({body: "message-6", message_sequence: 6});
    expect(first.page).toEqual({
      requested_limit: 500,
      effective_limit: 200,
      server_limit: 200,
      returned_count: 200,
      has_more: true,
      window_complete: false,
      truncated: true,
      next_cursor: expect.any(String),
    });

    const second = store.fetchInbox("agent_reader", {
      limit: 500,
      cursor: first.page.next_cursor,
    });
    expect(second.messages.map((message) => message.body)).toEqual([
      "message-5",
      "message-4",
      "message-3",
      "message-2",
      "message-1",
    ]);
    expect(second.page).toEqual({
      requested_limit: 500,
      effective_limit: 200,
      server_limit: 200,
      returned_count: 5,
      has_more: false,
      window_complete: true,
      truncated: false,
      next_cursor: null,
    });
    expect(
      new Set([...first.messages, ...second.messages].map((message) => message.message_id)).size,
    ).toBe(205);

    const anchor = first.messages[4];
    if (!anchor) throw new Error("expected the before-message anchor");
    expect(
      store.fetchInbox("agent_reader", {limit: 3, beforeMessageId: anchor.message_id}).messages,
    ).toEqual([
      expect.objectContaining({body: "message-200"}),
      expect.objectContaining({body: "message-199"}),
      expect.objectContaining({body: "message-198"}),
    ]);

    const newest = first.messages[0];
    if (!newest) throw new Error("expected the newest message");
    store.ackMessage(newest.message_id);
    expect(store.fetchInbox("agent_reader", {limit: 3, unreadOnly: true}).messages).toEqual([
      expect.objectContaining({body: "message-204"}),
      expect.objectContaining({body: "message-203"}),
      expect.objectContaining({body: "message-202"}),
    ]);
    expect(store.listMessages("agent_reader")).toHaveLength(205);
    expect(store.getMessage(second.messages.at(-1)!.message_id)).toMatchObject({body: "message-1"});
    expect(() => store.fetchInbox("agent_reader", {cursor: "not-a-cursor"})).toThrowError(
      expect.objectContaining({code: "invalid_cursor"}),
    );
    expect(() =>
      store.fetchInbox("agent_reader", {
        cursor: first.page.next_cursor,
        beforeMessageId: anchor.message_id,
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_pagination"}));
    store.close();
  });
});
