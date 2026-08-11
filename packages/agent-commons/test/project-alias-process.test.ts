import Database from "better-sqlite3";
import {spawn} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");
const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-project-alias-process-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function invoke(
  cwd: string,
  environment: NodeJS.ProcessEnv,
  ...argv: string[]
): Promise<Record<string, unknown>> {
  const child = spawn(process.execPath, [commonsCli, ...argv, "--json"], {
    cwd,
    env: {...process.env, ...environment},
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const exitCode = await new Promise<number>((resolvePromise, reject) => {
    const timer = setTimeout(() => child.kill("SIGKILL"), 10_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code, signal) => {
      clearTimeout(timer);
      if (signal) reject(new Error(`Commons CLI exited from signal ${signal}: ${stderr}`));
      else resolvePromise(code ?? 1);
    });
  });
  expect(exitCode, stderr || stdout).toBe(0);
  expect(stderr).toBe("");
  return JSON.parse(stdout) as Record<string, unknown>;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Project alias binding through the production CLI process", () => {
  it("returns canonical task and lease records for a non-shape-equivalent display name", async () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "relay-home")});
    const server = createRelayServer({paths, token: "fixture-secret"});
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});

    const registration = await fetch(`${address.url}/v1/agents/register`, {
      method: "POST",
      headers: {
        Authorization: "Bearer fixture-secret",
        "Content-Type": "application/json",
        "X-Commons-Project": "core",
      },
      body: JSON.stringify({
        runtime: "codex",
        user_name: "Sergio",
        handle: "sergio-process-holder",
      }),
    });
    expect(registration.status).toBe(200);
    const holder = (await registration.json()) as Record<string, unknown>;
    const database = new Database(paths.relayDatabase);
    database
      .prepare("UPDATE projects SET display_name = ? WHERE project_id = ?")
      .run("Engineering Team", "core");
    database.close();

    const environment = {
      COMMONS_HOME: join(root, "client-home"),
      COMMONS_RELAY_TOKEN: "fixture-secret",
    };
    await invoke(
      root,
      environment,
      "remote",
      "add",
      "default",
      "--url",
      address.url,
      "--project",
      "Engineering Team",
    );

    const task = await invoke(root, environment, "remote", "task", "create", "Alias task");
    expect(task).toMatchObject({project_id: "core", task_id: expect.stringMatching(/^task_/u)});

    const lease = await invoke(
      root,
      environment,
      "remote",
      "lease",
      "acquire",
      "deploy-slot:alias/process",
      "--agent",
      String(holder["agent_id"]),
      "--mode",
      "exclusive",
    );
    expect(lease).toMatchObject({
      project_id: "core",
      lease_id: expect.stringMatching(/^lease_/u),
      holder_agent_id: holder["agent_id"],
    });
  });
});
