import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-plan-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local plan CLI", () => {
  it("versions, displays, diffs, audits, and materializes plans", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const firstBody = join(root, "plan-v1.md");
    const secondBody = join(root, "plan-v2.md");
    const environment = {COMMONS_HOME: home};
    writeFileSync(firstBody, "alpha\nbeta\ngamma\n", "utf8");
    writeFileSync(secondBody, "alpha\nbeta changed\ngamma\n", "utf8");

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
    const agent = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "plan-owner",
    );
    const task = await invokeJson("task", "create", "Plan the migration", "--owner", String(agent["agent_id"]));
    const taskId = String(task["task_id"]);

    const first = await invokeJson(
      "plan",
      "publish",
      "--task",
      taskId,
      "--summary",
      "First",
      "--file",
      firstBody,
      "--agent",
      String(agent["agent_id"]),
    );
    expect(first).toEqual({
      plan_id: expect.stringMatching(/^plan_[0-9a-f]{16}$/),
      task_id: taskId,
      version: 1,
    });
    const second = await invokeJson(
      "plan",
      "publish",
      "--task",
      taskId,
      "--summary",
      "Second",
      "--file",
      secondBody,
      "--agent",
      String(agent["agent_id"]),
    );
    expect(second).toMatchObject({task_id: taskId, version: 2});

    expect(await invokeJson<unknown[]>("plan", "show", "--task", taskId)).toEqual([
      expect.objectContaining({
        plan_id: first["plan_id"],
        version: 1,
        summary: "First",
        body: "alpha\nbeta\ngamma\n",
        created_by: agent["agent_id"],
      }),
      expect.objectContaining({
        plan_id: second["plan_id"],
        version: 2,
        summary: "Second",
        body: "alpha\nbeta changed\ngamma\n",
      }),
    ]);
    expect(await invokeJson("plan", "diff", "--task", taskId, "--from", "1", "--to", "2")).toEqual({
      task_id: taskId,
      from: 1,
      to: 2,
      diff:
        `--- ${taskId}@v1\n` +
        `+++ ${taskId}@v2\n` +
        "@@ -1,4 +1,4 @@\n" +
        "-summary: First\n" +
        "+summary: Second\n" +
        " alpha\n" +
        "-beta\n" +
        "+beta changed\n" +
        " gamma\n",
    });

    const missingVersion = await invoke(
      "plan",
      "diff",
      "--task",
      taskId,
      "--from",
      "1",
      "--to",
      "9",
      "--json",
    );
    expect(missingVersion.exitCode).toBe(1);
    expect(JSON.parse(missingVersion.stdout)).toMatchObject({
      error: `unknown plan version for ${taskId}: 9`,
      error_code: "commons_error",
    });

    const orphan = await invokeJson(
      "plan",
      "publish",
      "--task",
      "task_orphan",
      "--summary",
      "Compatibility orphan",
    );
    expect(orphan).toMatchObject({task_id: "task_orphan", version: 1});

    expect(
      JSON.parse(readFileSync(join(home, "board", "plans", `${String(second["plan_id"])}.json`), "utf8")),
    ).toMatchObject({task_id: taskId, version: 2, summary: "Second"});
    const auditTypes = readFileSync(join(home, "board", "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes.filter((eventType) => eventType === "plan.published")).toHaveLength(3);
  });
});
