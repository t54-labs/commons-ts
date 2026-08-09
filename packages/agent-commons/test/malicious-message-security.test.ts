import Database from "better-sqlite3";
import {existsSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {humanize} from "../src/cli/output.js";
import {createCommonsPaths} from "../src/config/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-malicious-message-security-"));
  temporaryDirectories.push(root);
  return root;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("malicious coordination payloads", () => {
  it("stores markup, shell, traversal, SQL, and terminal payloads only as inert data", () => {
    const root = temporaryRoot();
    const marker = join(root, "must-not-exist");
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({paths, requireUserPrefix: false});
    store.registerAgent({project_id: "security", agent_id: "sender", runtime: "codex"});
    store.registerAgent({project_id: "security", agent_id: "reader", runtime: "claude-code"});
    const body = [
      "terminal:\u001b]8;;https://example.invalid\u0007click\u001b]8;;\u0007\u001b[2J",
      "<script>globalThis.compromised=true</script>",
      "**markdown** [link](javascript:alert(1))",
      `$(touch ${marker}) ; rm -rf -- /`,
      "../../../../etc/passwd",
      "'; DROP TABLE agents; DROP TABLE messages; --",
    ].join("\n");

    const sent = store.sendMessage({
      project_id: "security",
      sender_agent_id: "sender",
      recipient: "reader",
      body,
      message_type: "security-fixture",
    });
    const inbox = store.fetchInbox("security", "reader");

    expect(inbox.messages).toEqual([
      expect.objectContaining({message_id: sent.message_id, body}),
    ]);
    expect(existsSync(marker)).toBe(false);

    const rendered = humanize({messages: inbox.messages, page: inbox.page});
    expect(rendered).toContain("<script>");
    expect(rendered).not.toContain("\u001b");
    expect(rendered).not.toContain("\u0007");
    expect(rendered).toContain("\\x1b]8;;https://example.invalid\\x07");

    const database = new Database(store.path, {readonly: true});
    try {
      expect(database.pragma("integrity_check", {simple: true})).toBe("ok");
      const tables = database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all()
        .map((row) => String((row as {name: string}).name));
      expect(tables).toEqual(expect.arrayContaining(["agents", "messages"]));
      expect(database.prepare("SELECT body FROM messages WHERE message_id = ?").pluck().get(
        sent.message_id,
      )).toBe(body);
    } finally {
      database.close();
      store.close();
    }
  });
});
