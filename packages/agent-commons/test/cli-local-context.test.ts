import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-context-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local context CLI", () => {
  it("publishes, requests, filters, redacts, and materializes task context", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const summaryFile = join(root, "context.md");
    const environment = {COMMONS_HOME: home};
    writeFileSync(summaryFile, "File context password=file-secret", "utf8");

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
    const publisher = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "context-publisher",
    );
    const reader = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "context-reader",
    );
    const publisherId = String(publisher["agent_id"]);
    const readerId = String(reader["agent_id"]);
    const task = await invokeJson("task", "create", "Share migration state", "--owner", publisherId);
    const taskId = String(task["task_id"]);

    const first = await invokeJson(
      "context",
      "publish",
      "--task",
      taskId,
      "--summary",
      "Database token=first-secret is ready",
      "--agent",
      publisherId,
    );
    const firstId = String(first["message_id"]);
    expect(await invokeJson("msg", "read", firstId)).toMatchObject({
      task_id: taskId,
      sender_agent_id: publisherId,
      recipient_agent_id: null,
      message_type: "context",
      body: "Database token=[REDACTED] is ready",
    });

    const second = await invokeJson(
      "context",
      "publish",
      "--task",
      taskId,
      "--summary",
      "This value is overridden",
      "--summary-file",
      summaryFile,
      "--agent",
      publisherId,
    );
    const secondId = String(second["message_id"]);
    const shown = await invokeJson<unknown[]>("context", "show", "--task", taskId);
    expect(shown).toHaveLength(2);
    expect(shown).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message_id: secondId,
          body: "File context password=[REDACTED]",
          message_type: "context",
        }),
        expect.objectContaining({message_id: firstId}),
      ]),
    );

    const request = await invokeJson(
      "context",
      "request",
      `@${readerId}`,
      "--task",
      taskId,
      "--reason",
      "Confirm api_key=request-secret",
      "--sender",
      publisherId,
    );
    const requestId = String(request["message_id"]);
    expect(await invokeJson("msg", "read", requestId)).toMatchObject({
      task_id: taskId,
      sender_agent_id: publisherId,
      recipient_agent_id: readerId,
      message_type: "context-request",
      body: "Context request: Confirm api_key=[REDACTED]",
    });
    expect(await invokeJson<unknown[]>("context", "show")).toHaveLength(2);
    expect(await invokeJson<unknown[]>("inbox", "--agent", readerId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({message_id: firstId}),
        expect.objectContaining({message_id: secondId}),
        expect.objectContaining({message_id: requestId}),
      ]),
    );

    const missingSummary = await invoke(
      "context",
      "publish",
      "--task",
      taskId,
      "--json",
    );
    expect(missingSummary).toEqual({
      exitCode: 2,
      stderr: "",
      stdout: `${JSON.stringify({error: "context publish requires --summary or --summary-file"}, null, 2)}\n`,
    });
    const unreadable = await invoke(
      "context",
      "publish",
      "--task",
      taskId,
      "--summary-file",
      join(root, "missing.md"),
      "--json",
    );
    expect(unreadable.exitCode).toBe(1);
    expect(JSON.parse(unreadable.stdout)).toMatchObject({
      error_code: "context_summary_file_unreadable",
    });

    expect(
      JSON.parse(
        readFileSync(join(home, "board", "inbox", "broadcast", `${secondId}.json`), "utf8"),
      ),
    ).toMatchObject({message_type: "context", body: "File context password=[REDACTED]"});
    expect(
      JSON.parse(
        readFileSync(join(home, "board", "inbox", readerId, `${requestId}.json`), "utf8"),
      ),
    ).toMatchObject({message_type: "context-request", recipient_agent_id: readerId});
  });
});
