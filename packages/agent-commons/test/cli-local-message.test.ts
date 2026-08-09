import Database from "better-sqlite3";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {MAX_CLI_FILE_INPUT_BYTES} from "../src/cli/file-input.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-message-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local message CLI", () => {
  it("coordinates direct messages, broadcasts, replies, inboxes, redaction, and ACKs", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const broadcastFile = join(root, "broadcast.txt");
    const environment = {COMMONS_HOME: home};
    writeFileSync(broadcastFile, "Broadcast secret: hidden-value", "utf8");

    async function invoke(...argv: string[]): Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli(argv, {environment, cwd: root, io});
      return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
    }

    async function invokeJson<T = Record<string, unknown>>(...argv: string[]): Promise<T> {
      const result = await invoke(...argv, "--json");
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as T;
    }

    await invokeJson("user", "set", "--name", "Sergio");
    const sender = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "message-sender",
    );
    const recipient = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "message-recipient",
    );
    const senderId = String(sender["agent_id"]);
    const recipientId = String(recipient["agent_id"]);
    const task = await invokeJson("task", "create", "Coordinate the migration", "--owner", senderId);
    const taskId = String(task["task_id"]);

    const oversizedFile = join(root, "oversized-message.txt");
    writeFileSync(oversizedFile, "", "utf8");
    truncateSync(oversizedFile, MAX_CLI_FILE_INPUT_BYTES + 1);
    const oversized = await invoke(
      "msg",
      "broadcast",
      "--file",
      oversizedFile,
      "--sender",
      senderId,
      "--json",
    );
    expect(oversized.exitCode).toBe(1);
    expect(oversized.stderr).toBe("");
    expect(JSON.parse(oversized.stdout)).toMatchObject({
      error_code: "message_file_too_large",
      details: {
        file: oversizedFile,
        maximum_bytes: MAX_CLI_FILE_INPUT_BYTES,
        actual_bytes: MAX_CLI_FILE_INPUT_BYTES + 1,
      },
    });
    expect(await invokeJson<unknown[]>("msg", "inbox")).toEqual([]);

    const direct = await invokeJson(
      "msg",
      "send",
      `@${recipientId}`,
      "Use token=local-secret after approval.",
      "--sender",
      senderId,
      "--task",
      taskId,
      "--type",
      "question",
    );
    expect(direct).toEqual({
      message_id: expect.stringMatching(/^msg_[0-9a-f]{16}$/),
      thread_id: expect.stringMatching(/^thread_[0-9a-f]{16}$/),
      redacted: true,
    });
    const directId = String(direct["message_id"]);
    expect(await invokeJson("msg", "read", directId)).toMatchObject({
      message_id: directId,
      thread_id: direct["thread_id"],
      task_id: taskId,
      sender_agent_id: senderId,
      recipient_agent_id: recipientId,
      message_type: "question",
      body: "Use token=[REDACTED] after approval.",
      acked_at: null,
      untrusted: true,
    });

    const broadcast = await invokeJson(
      "msg",
      "broadcast",
      "This positional body loses to --file.",
      "--file",
      broadcastFile,
      "--resource",
      "env:matrix/staging",
      "--sender",
      senderId,
      "--task",
      taskId,
    );
    expect(broadcast).toMatchObject({redacted: true});
    const broadcastId = String(broadcast["message_id"]);
    expect(await invokeJson("msg", "read", broadcastId)).toMatchObject({
      message_type: "broadcast",
      recipient_agent_id: null,
      body: "Broadcast secret=[REDACTED]",
      untrusted: true,
    });

    const recipientInbox = await invokeJson<unknown[]>("msg", "inbox", "--agent", recipientId);
    expect(recipientInbox).toHaveLength(2);
    expect(recipientInbox).toEqual(
      expect.arrayContaining([
        expect.objectContaining({message_id: directId}),
        expect.objectContaining({message_id: broadcastId}),
      ]),
    );
    expect(await invokeJson<unknown[]>("inbox", "--agent", recipientId)).toEqual(recipientInbox);
    expect(await invokeJson<unknown[]>("msg", "inbox")).toHaveLength(2);
    expect(await invokeJson<unknown[]>("msg", "inbox", "--agent", senderId)).toEqual([
      expect.objectContaining({message_id: broadcastId}),
    ]);

    const reply = await invokeJson(
      "msg",
      "reply",
      directId,
      "Resolved with password=temporary-value",
      "--sender",
      recipientId,
    );
    expect(reply).toMatchObject({thread_id: direct["thread_id"], redacted: true});
    const replyId = String(reply["message_id"]);
    expect(await invokeJson("msg", "read", replyId)).toMatchObject({
      thread_id: direct["thread_id"],
      task_id: taskId,
      sender_agent_id: recipientId,
      recipient_agent_id: senderId,
      message_type: "answer",
      body: "Resolved with password=[REDACTED]",
    });
    expect(await invokeJson<unknown[]>("msg", "inbox", "--agent", senderId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({message_id: broadcastId}),
        expect.objectContaining({message_id: replyId}),
      ]),
    );

    expect(await invokeJson("msg", "ack", directId)).toEqual({ok: true, message_id: directId});
    expect(await invokeJson("msg", "ack", "msg_missing")).toEqual({
      ok: true,
      message_id: "msg_missing",
    });
    expect(await invokeJson("msg", "read", directId)).toMatchObject({acked_at: expect.any(String)});
    const firstPage = await invokeJson(
      "msg",
      "inbox",
      "--agent",
      recipientId,
      "--limit",
      "1",
      "--envelope",
    );
    expect(firstPage).toMatchObject({
      messages: [expect.objectContaining({message_id: broadcastId})],
      page: {
        requested_limit: 1,
        effective_limit: 1,
        returned_count: 1,
        has_more: true,
        window_complete: false,
        next_cursor: expect.any(String),
      },
    });
    expect(
      await invokeJson(
        "inbox",
        "--agent",
        recipientId,
        "--cursor",
        String((firstPage["page"] as {next_cursor: string}).next_cursor),
        "--envelope",
      ),
    ).toMatchObject({
      messages: [expect.objectContaining({message_id: directId})],
      page: {has_more: false, window_complete: true},
    });
    expect(
      await invokeJson(
        "msg",
        "inbox",
        "--agent",
        recipientId,
        "--unread-only",
        "--envelope",
      ),
    ).toMatchObject({
      messages: [expect.objectContaining({message_id: broadcastId})],
      page: {returned_count: 1, window_complete: true},
    });
    const invalidCursor = await invoke(
      "msg",
      "inbox",
      "--agent",
      recipientId,
      "--cursor",
      "not-a-cursor",
      "--envelope",
      "--json",
    );
    expect(invalidCursor.exitCode).toBe(1);
    expect(JSON.parse(invalidCursor.stdout)).toMatchObject({error_code: "invalid_cursor"});
    expect(await invokeJson("msg", "get", broadcastId)).toMatchObject({
      message_id: broadcastId,
      audience_policy: "active_agents_at_send",
      receipts: [],
      receipt_summary: {
        eligible_agent_count: 1,
        acked_count: 0,
        all_acked: false,
      },
    });
    const acknowledged = await invokeJson(
      "msg",
      "ack",
      broadcastId,
      "--agent",
      recipientId,
    );
    expect(acknowledged).toMatchObject({
      ok: true,
      message_id: broadcastId,
      agent_id: recipientId,
      acked_at: expect.any(String),
      newly_acked: true,
    });
    expect(
      await invokeJson("msg", "ack", broadcastId, "--agent", recipientId),
    ).toMatchObject({newly_acked: false, acked_at: acknowledged["acked_at"]});
    expect(await invokeJson("msg", "get", broadcastId)).toMatchObject({
      receipts: [{agent_id: recipientId, acked_at: acknowledged["acked_at"]}],
      receipt_summary: {eligible_agent_count: 1, acked_count: 1, all_acked: true},
    });
    const unknownRead = await invoke("msg", "read", "msg_missing", "--json");
    expect(unknownRead.exitCode).toBe(1);
    expect(JSON.parse(unknownRead.stdout)).toMatchObject({error: "unknown message: msg_missing"});

    expect(
      JSON.parse(readFileSync(join(home, "board", "inbox", recipientId, `${directId}.json`), "utf8")),
    ).toMatchObject({message_id: directId, acked_at: expect.any(String)});
    expect(
      JSON.parse(readFileSync(join(home, "board", "inbox", "broadcast", `${broadcastId}.json`), "utf8")),
    ).toMatchObject({message_id: broadcastId, recipient_agent_id: null, acked_at: expect.any(String)});
    expect(
      JSON.parse(readFileSync(join(home, "board", "inbox", senderId, `${replyId}.json`), "utf8")),
    ).toMatchObject({message_id: replyId, thread_id: direct["thread_id"]});
    const status = JSON.parse(readFileSync(join(home, "board", "status.json"), "utf8")) as {
      unread_messages: Array<{message_id: string}>;
    };
    expect(status.unread_messages.map((message) => message.message_id)).toEqual([replyId]);
    const auditTypes = readFileSync(join(home, "board", "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes.filter((eventType) => eventType === "message.sent")).toHaveLength(3);
    expect(auditTypes.filter((eventType) => eventType === "message.acked")).toHaveLength(3);

    const database = new Database(join(home, "state", "commons.db"), {readonly: true});
    expect(database.prepare("SELECT COUNT(*) AS count FROM message_threads").get()).toEqual({count: 2});
    expect(
      database
        .prepare("SELECT thread_id, task_id, message_type FROM messages WHERE message_id = ?")
        .get(replyId),
    ).toEqual({thread_id: direct["thread_id"], task_id: taskId, message_type: "answer"});
    expect(
      database
        .prepare("SELECT message_id, agent_id FROM message_receipts ORDER BY message_id, agent_id")
        .all(),
    ).toEqual(
      expect.arrayContaining([
        {message_id: broadcastId, agent_id: recipientId},
        {message_id: directId, agent_id: recipientId},
      ]),
    );
    database.close();
  });
});
