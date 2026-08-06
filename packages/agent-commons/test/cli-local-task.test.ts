import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-task-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local task CLI", () => {
  it("persists the complete Python-compatible lifecycle to SQLite and the Board", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const summaryFile = join(root, "summary.txt");
    const environment = {COMMONS_HOME: home};
    writeFileSync(summaryFile, "Waiting for the staging credential.\n", "utf8");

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
    const owner = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "task-owner",
    );
    const successorOwner = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "successor-owner",
    );
    const created = await invokeJson(
      "task",
      "create",
      "Ship the staging migration",
      "--owner",
      String(owner["agent_id"]),
    );
    expect(created).toEqual({
      task_id: expect.stringMatching(/^task_[0-9a-f]{16}$/),
      title: "Ship the staging migration",
      status: "created",
    });
    const taskId = String(created["task_id"]);
    expect(await invokeJson("task", "show", taskId)).toMatchObject({
      task_id: taskId,
      title: "Ship the staging migration",
      status: "created",
      owner_agent_id: owner["agent_id"],
      summary: null,
    });

    expect(
      await invokeJson(
        "task",
        "update",
        taskId,
        "--status",
        "awaiting_external_approval",
        "--summary",
        "This value loses to the file.",
        "--summary-file",
        summaryFile,
        "--owner",
        String(successorOwner["agent_id"]),
      ),
    ).toMatchObject({
      task_id: taskId,
      status: "awaiting_external_approval",
      summary: "Waiting for the staging credential.\n",
      owner_agent_id: successorOwner["agent_id"],
    });
    expect(await invokeJson("task", "claim", taskId, "--summary", "Claimed by the owner.")).toMatchObject({
      status: "claimed",
      summary: "Claimed by the owner.",
    });
    expect(
      await invokeJson(
        "task",
        "block",
        taskId,
        "--summary",
        "This value loses to reason.",
        "--reason",
        "Staging is locked by another migration.",
      ),
    ).toMatchObject({
      status: "blocked",
      summary: "This value loses to reason.",
    });
    expect(await invokeJson("task", "unblock", taskId, "--reason", "The lock was released.")).toMatchObject({
      status: "claimed",
      summary: "The lock was released.",
    });
    expect(await invokeJson("task", "complete", taskId, "--summary", "Migration completed.")).toMatchObject({
      status: "completed",
      summary: "Migration completed.",
    });
    expect(await invokeJson("task", "fail", taskId, "--reason", "Post-check failed.")).toMatchObject({
      status: "failed",
      summary: "Post-check failed.",
    });
    expect(await invokeJson("task", "cancel", taskId, "--summary-file", summaryFile)).toMatchObject({
      status: "cancelled",
      summary: "Waiting for the staging credential.\n",
    });

    expect(await invokeJson<unknown[]>("task", "list")).toEqual([
      expect.objectContaining({task_id: taskId, status: "cancelled"}),
    ]);
    const unknown = await invoke("task", "show", "task_missing", "--json");
    expect(unknown.exitCode).toBe(1);
    expect(unknown.stderr).toBe("");
    expect(JSON.parse(unknown.stdout)).toMatchObject({
      error: "unknown task: task_missing",
      error_code: "commons_error",
      error_source: "commons-cli",
    });

    expect(
      JSON.parse(readFileSync(join(home, "board", "tasks", `${taskId}.json`), "utf8")),
    ).toMatchObject({
      task_id: taskId,
      status: "cancelled",
      owner_agent_id: successorOwner["agent_id"],
    });
    expect(JSON.parse(readFileSync(join(home, "board", "status.json"), "utf8"))).toMatchObject({
      tasks: [expect.objectContaining({task_id: taskId, status: "cancelled"})],
    });
    const auditTypes = readFileSync(join(home, "board", "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes.filter((eventType) => eventType === "task.created")).toHaveLength(1);
    expect(auditTypes.filter((eventType) => eventType === "task.updated")).toHaveLength(7);
  });
});
