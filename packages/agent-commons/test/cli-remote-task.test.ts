import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-remote-task-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote task CLI over real Relay HTTP", () => {
  it("creates, updates, filters, and shows a task with optimistic concurrency", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "client-home");
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const environment = {COMMONS_HOME: home, COMMONS_RELAY_TOKEN: "fixture-secret"};

    async function invoke(...argv: string[]): Promise<{exitCode: number; value: unknown}> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli([...argv, "--json"], {environment, cwd: root, io});
      expect(stderr).toEqual([]);
      return {exitCode, value: JSON.parse(stdout.join("")) as unknown};
    }

    expect((await invoke("user", "set", "--name", "Sergio")).exitCode).toBe(0);
    expect(
      (
        await invoke(
          "remote",
          "add",
          "default",
          "--url",
          address.url,
          "--project",
          "fixture",
        )
      ).exitCode,
    ).toBe(0);
    const registration = await invoke(
      "remote",
      "agent",
      "register",
      "--runtime",
      "codex",
      "--handle",
      "task-owner",
    );
    expect(registration.exitCode).toBe(0);
    const owner = registration.value as Record<string, unknown>;
    const directCreate = await fetch(`${address.url}/v1/tasks`, {
      method: "POST",
      headers: {
        Authorization: "Bearer fixture-secret",
        "Content-Type": "application/json",
        "X-Commons-Project": "fixture",
      },
      body: JSON.stringify({title: "Direct HTTP status fixture"}),
    });
    expect(directCreate.status).toBe(201);
    const directTask = (await directCreate.json()) as Record<string, unknown>;
    const directUpdate = await fetch(
      `${address.url}/v1/tasks/${encodeURIComponent(String(directTask["task_id"]))}`,
      {
        method: "PATCH",
        headers: {
          Authorization: "Bearer fixture-secret",
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({summary: "Updated over direct HTTP"}),
      },
    );
    expect(directUpdate.status).toBe(200);
    expect(await directUpdate.json()).toMatchObject({summary: "Updated over direct HTTP"});
    const invalidLimit = await fetch(`${address.url}/v1/tasks?limit=501`, {
      headers: {
        Authorization: "Bearer fixture-secret",
        "X-Commons-Project": "fixture",
      },
    });
    expect(invalidLimit.status).toBe(400);
    expect(await invalidLimit.json()).toMatchObject({error_code: "invalid_query_parameter"});
    const blocker = await invoke("remote", "task", "create", "Prepare schema");
    expect(blocker.exitCode).toBe(0);
    const blockerId = String((blocker.value as Record<string, unknown>)["task_id"]);
    const created = await invoke(
      "remote",
      "task",
      "create",
      "Ship migration",
      "--owner",
      String(owner["agent_id"]),
      "--summary",
      "Run the guarded migration",
      "--status",
      "in_progress",
      "--current-step",
      "Review schema",
      "--next-step",
      "Acquire database lease",
      "--progress",
      "20",
      "--blocked-by",
      blockerId,
      "--blocked-by",
      blockerId,
    );
    expect(created).toMatchObject({
      exitCode: 0,
      value: {
        status: "in_progress",
        progress_percent: 20,
        blocked_by: [blockerId],
        owner: {agent_id: owner["agent_id"], status: "busy"},
        version: 1,
      },
    });
    const taskId = String((created.value as Record<string, unknown>)["task_id"]);
    const updated = await invoke(
      "remote",
      "task",
      "update",
      taskId,
      "--status",
      "ready_for_review",
      "--summary",
      "Ready for review",
      "--progress",
      "80",
      "--expected-version",
      "1",
    );
    expect(updated).toMatchObject({exitCode: 0, value: {status: "ready_for_review", version: 2}});
    expect(
      await invoke(
        "remote",
        "task",
        "list",
        "--status",
        "ready_for_review",
        "--owner",
        String(owner["agent_id"]),
        "--limit",
        "10",
      ),
    ).toMatchObject({exitCode: 0, value: [expect.objectContaining({task_id: taskId})]});
    expect(await invoke("remote", "task", "show", taskId)).toMatchObject({
      exitCode: 0,
      value: {task_id: taskId, blocked_by: [blockerId], version: 2},
    });
    expect(
      await invoke(
        "remote",
        "task",
        "update",
        taskId,
        "--summary",
        "stale write",
        "--expected-version",
        "1",
      ),
    ).toMatchObject({exitCode: 2, value: {error_code: "task_version_conflict"}});
  });
});
