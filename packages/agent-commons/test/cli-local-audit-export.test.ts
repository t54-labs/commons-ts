import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-audit-export-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local audit and export CLI", () => {
  it("queries verified evidence and renders deterministic task and resource reports", async () => {
    const root = makeTemporaryDirectory();
    const environment = {COMMONS_HOME: join(root, "home")};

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
    const agent = await invokeJson("agent", "register", "--runtime", "codex", "--name", "audit");
    const agentId = String(agent["agent_id"]);
    const task = await invokeJson("task", "create", "Audit release evidence", "--owner", agentId);
    const taskId = String(task["task_id"]);
    await invokeJson(
      "plan",
      "publish",
      "--task",
      taskId,
      "--summary",
      "Deploy after review",
      "--agent",
      agentId,
    );
    await invokeJson(
      "msg",
      "broadcast",
      "Release evidence ready",
      "--sender",
      agentId,
      "--task",
      taskId,
    );
    const lease = await invokeJson(
      "lease",
      "acquire",
      "env:audit/staging",
      "--mode",
      "exclusive",
      "--agent",
      agentId,
    );

    expect(await invokeJson("audit", "verify")).toMatchObject({ok: true, errors: []});
    expect(await invokeJson<unknown[]>("audit", "recent", "--limit", "2")).toHaveLength(2);
    expect(await invokeJson<unknown[]>("audit", "task", taskId, "--limit", "20")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({event_type: "task.created"}),
        expect.objectContaining({event_type: "plan.published"}),
        expect.objectContaining({event_type: "message.sent"}),
      ]),
    );
    expect(
      await invokeJson<unknown[]>("audit", "resource", "ENV:AUDIT/STAGING", "--limit", "20"),
    ).toEqual(expect.arrayContaining([expect.objectContaining({event_type: "lease.granted"})]));

    const taskReport = await invokeJson<string>("export", "task", taskId);
    expect(taskReport).toContain(`# Commons Task Report: ${taskId}\n`);
    expect(taskReport).toContain("- Title: Audit release evidence\n");
    expect(taskReport).toContain("## Plans\n\n### Version 1\n\nDeploy after review\n");
    expect(taskReport).toContain("## Messages\n");
    expect(taskReport).toContain("Release evidence ready");
    expect(taskReport).toContain("## Audit\n");
    expect(taskReport.endsWith("\n")).toBe(true);

    const resourceReport = await invokeJson<string>("export", "resource", "env:audit/staging");
    expect(resourceReport).toContain("# Commons Resource Report: env:audit/staging\n");
    expect(resourceReport).toContain(
      `- \`${String(lease["lease_id"])}\` exclusive active holder=${agentId} epoch=1\n`,
    );
    expect(resourceReport).toContain("## Audit\n");

    const invalidFormat = await invoke(
      "export",
      "task",
      taskId,
      "--format",
      "json",
      "--json",
    );
    expect(invalidFormat.exitCode).toBe(2);
    expect(invalidFormat.stderr).toContain("invalid choice: 'json'");
  });
});
