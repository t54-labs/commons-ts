import Database from "better-sqlite3";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createRelayClient} from "../src/client/index.js";
import {createCommonsPaths, createRemoteConfigStore} from "../src/config/index.js";

interface Runtime {
  label: "python" | "typescript";
  command: string;
  prefix: string[];
}

interface RunningRelay {
  child: ChildProcess;
  databasePath: string;
  stderr: string[];
  stdout: string[];
  stop(): Promise<void>;
  url: string;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const PROCESS_MATRIX_TIMEOUT_MS = 15_000;
const relayProcesses: RunningRelay[] = [];
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-identity-matrix-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runtime(label: Runtime["label"]): Runtime {
  if (label === "python") {
    if (!pythonCli) throw new Error("COMMONS_PYTHON_CLI is required for the compatibility matrix");
    return {label, command: pythonCli, prefix: []};
  }
  return {label, command: process.execPath, prefix: [typescriptCli]};
}

async function reservePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("test socket has no TCP address");
  const port = address.port;
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return port;
}

async function relayResponds(url: string): Promise<boolean> {
  try {
    const response = await fetch(`${url}/health`, {signal: AbortSignal.timeout(100)});
    return response.ok && ((await response.json()) as {ok?: unknown}).ok === true;
  } catch {
    return false;
  }
}

async function waitForRelay(child: ChildProcess, url: string, output: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Relay exited before readiness: ${output()}`);
    }
    if (await relayResponds(url)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`Relay did not become ready: ${output()}`);
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill("SIGTERM");
  const stopped = await Promise.race([
    new Promise<boolean>((resolvePromise) => child.once("exit", () => resolvePromise(true))),
    new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), 2_000)),
  ]);
  if (stopped) return;
  child.kill("SIGKILL");
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
}

async function startRelay(
  relayRuntime: Runtime,
  root: string,
  token: string,
  consoleToken?: string,
): Promise<RunningRelay> {
  const port = await reservePort();
  const url = `http://127.0.0.1:${port}`;
  const databasePath = join(root, `${relayRuntime.label}-relay.db`);
  const child = spawn(
    relayRuntime.command,
    [
      ...relayRuntime.prefix,
      "relay",
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--db",
      databasePath,
      "--token",
      token,
    ],
    {
      env: {
        ...process.env,
        COMMONS_HOME: join(root, `${relayRuntime.label}-relay-home`),
        ...(consoleToken === undefined ? {} : {COMMONS_CONSOLE_TOKEN: consoleToken}),
        HTTP_PROXY: "not-a-url",
        HTTPS_PROXY: "not-a-url",
        NO_PROXY: "",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const stdout: string[] = [];
  const stderr: string[] = [];
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => stdout.push(chunk));
  child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
  const running: RunningRelay = {
    child,
    databasePath,
    stderr,
    stdout,
    url,
    stop: async () => stopProcess(child),
  };
  relayProcesses.push(running);
  await waitForRelay(child, url, () => `${stdout.join("")}\n${stderr.join("")}`);
  return running;
}

function invoke(
  clientRuntime: Runtime,
  home: string,
  token: string,
  ...argv: string[]
): Record<string, unknown> | Record<string, unknown>[] {
  const result = spawnSync(clientRuntime.command, [...clientRuntime.prefix, ...argv, "--json"], {
    cwd: dirname(home),
    encoding: "utf8",
    env: {
      ...process.env,
      COMMONS_HOME: home,
      COMMONS_AGENT_RUNTIME: clientRuntime.label === "typescript" ? "codex" : "claude-code",
      MATRIX_RELAY_TOKEN: token,
      HTTP_PROXY: "not-a-url",
      HTTPS_PROXY: "not-a-url",
      NO_PROXY: "",
    },
  });
  if (result.status !== 0) {
    throw new Error(
      `${clientRuntime.label} CLI failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`,
    );
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Record<string, unknown> | Record<string, unknown>[];
}

afterEach(async () => {
  await Promise.all(relayProcesses.splice(0).map(async (relay) => relay.stop()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const matrixDescribe = pythonCli ? describe : describe.skip;

matrixDescribe("Python 0.4 and TypeScript coordination interoperability", () => {
  it("uses the frozen Python 0.4.0 oracle", () => {
    const oracle = runtime("python");
    const result = spawnSync(oracle.command, [...oracle.prefix, "version", "--json"], {
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({version: "0.4.0"});
  });

  it("streams durable events from the frozen Python Relay", async () => {
    const root = makeTemporaryDirectory();
    const token = "matrix-typescript-python-events";
    const consoleToken = "matrix-typescript-python-console";
    const relay = await startRelay(runtime("python"), root, token, consoleToken);
    const config = createRemoteConfigStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "typescript-event-client")}),
      environment: {
        MATRIX_RELAY_TOKEN: token,
        MATRIX_CONSOLE_TOKEN: consoleToken,
      },
    });
    config.add({
      name: "default",
      url: relay.url,
      tokenEnv: "MATRIX_RELAY_TOKEN",
      consoleTokenEnv: "MATRIX_CONSOLE_TOKEN",
      project: "matrix",
    });
    const client = createRelayClient({config, environment: {}, eventStreamTimeoutMs: 3_000});
    const agent = await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-stream-client",
    });
    const stream = client.streamEvents({signal: AbortSignal.timeout(3_000)});
    try {
      const first = await stream.next();
      expect(first.done).toBe(false);
      expect(first.value).toMatchObject({
        project_id: "matrix",
        event_type: "agent.registered",
        actor_agent_id: agent["agent_id"],
      });
    } finally {
      await stream.return(undefined);
      await client.close();
    }
  });

  it("coordinates fenced leases through the frozen Python Relay", async () => {
    const root = makeTemporaryDirectory();
    const token = "matrix-typescript-python-leases";
    const relay = await startRelay(runtime("python"), root, token);
    const config = createRemoteConfigStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "typescript-lease-client")}),
      environment: {MATRIX_RELAY_TOKEN: token},
    });
    config.add({
      name: "python-team",
      url: relay.url,
      tokenEnv: "MATRIX_RELAY_TOKEN",
      project: "matrix",
    });
    const client = createRelayClient({config, remote: "python-team", environment: {}});
    try {
      const holder = await client.request<Record<string, unknown>>({
        method: "POST",
        path: "/v1/agents/register",
        project: "matrix",
        payload: {
          runtime: "auto",
          user_name: "Sergio",
          handle: "sergio-python-lease-holder",
        },
      });
      expect(holder).toMatchObject({runtime: "custom"});
      const contender = await client.registerAgent({
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-python-lease-contender",
      });
      const acquired = await client.acquireLease({
        resource_id: "deploy-slot:api/staging",
        holder_agent_id: holder["agent_id"],
        mode: "exclusive",
        ttl: "1m",
      });
      expect(acquired).toMatchObject({
        holder_agent_id: holder["agent_id"],
        canonical_resource_id: "deploy-slot:api/staging",
        fencing_epoch: 1,
      });
      await expect(
        client.acquireLease({
          resource_id: "DEPLOY-SLOT:api//staging/",
          holder_agent_id: contender["agent_id"],
          mode: "exclusive",
        }),
      ).rejects.toMatchObject({
        code: "lease_conflict",
        details: expect.objectContaining({
          safe_next_actions: expect.arrayContaining([
            expect.stringMatching(/--remote python-team.*--project matrix/),
          ]),
        }),
      });
      await expect(
        client.renewLease(acquired.lease_id, String(holder["agent_id"]), 0, "2h"),
      ).rejects.toMatchObject({code: "stale_fencing_epoch"});
      await expect(
        client.renewLease(
          acquired.lease_id,
          String(holder["agent_id"]),
          acquired.fencing_epoch,
          "2h",
        ),
      ).resolves.toMatchObject({ok: true, ttl_seconds: 7_200});
      await expect(
        client.releaseLease(
          acquired.lease_id,
          String(holder["agent_id"]),
          acquired.fencing_epoch,
        ),
      ).resolves.toMatchObject({ok: true, newly_released: true});
      await expect(client.listLeases(true)).resolves.toEqual([]);
    } finally {
      await client.close();
    }
  });

  it("normalizes frozen Python automatic registration in the TypeScript Relay", async () => {
    const root = makeTemporaryDirectory();
    const token = "matrix-python-auto-typescript-relay";
    const relay = await startRelay(runtime("typescript"), root, token);
    const client = runtime("python");
    const home = join(root, "python-auto-client-home");
    invoke(client, home, token, "user", "set", "--name", "Sergio");
    invoke(
      client,
      home,
      token,
      "remote",
      "add",
      "default",
      "--url",
      relay.url,
      "--token-env",
      "MATRIX_RELAY_TOKEN",
      "--project",
      "matrix",
    );

    const registered = invoke(
      client,
      home,
      token,
      "remote",
      "agent",
      "register",
      "--runtime",
      "auto",
      "--handle",
      "python-auto-typescript-relay",
    ) as Record<string, unknown>;
    expect(registered).toMatchObject({runtime: "custom"});

    await relay.stop();
    const database = new Database(relay.databasePath, {readonly: true});
    expect(
      database
        .prepare("SELECT runtime FROM agents WHERE project_id = ? AND agent_id = ?")
        .get("matrix", registered["agent_id"]),
    ).toEqual({runtime: "custom"});
    database.close();
  }, PROCESS_MATRIX_TIMEOUT_MS);

  const combinations = [
    ["python", "python"],
    ["python", "typescript"],
    ["typescript", "python"],
    ["typescript", "typescript"],
  ] as const;

  for (const [clientLabel, relayLabel] of combinations) {
    it(`${clientLabel} client -> ${relayLabel} Relay`, async () => {
      const root = makeTemporaryDirectory();
      const token = `matrix-${clientLabel}-${relayLabel}`;
      const relay = await startRelay(runtime(relayLabel), root, token);
      const client = runtime(clientLabel);
      const home = join(root, `${clientLabel}-client-home`);
      invoke(client, home, token, "user", "set", "--name", "Sergio");
      invoke(
        client,
        home,
        token,
        "remote",
        "add",
        "default",
        "--url",
        relay.url,
        "--token-env",
        "MATRIX_RELAY_TOKEN",
        "--project",
        "matrix",
      );
      expect(invoke(client, home, token, "remote", "status")).toMatchObject({
        ok: true,
        project: "matrix",
      });
      const registered = invoke(
        client,
        home,
        token,
        "remote",
        "agent",
        "register",
        "--runtime",
        clientLabel === "python" ? "claude-code" : "auto",
        "--workspace",
        `/private/${clientLabel}-${relayLabel}/platform-api`,
        "--device-name",
        `${clientLabel} device`,
        "--handle",
        `${clientLabel}-${relayLabel}`,
      ) as Record<string, unknown>;
      expect(registered).toMatchObject({
        project_id: "matrix",
        handle: `sergio-${clientLabel}-${relayLabel}`,
        runtime: clientLabel === "python" ? "claude-code" : "codex",
        user_name: "Sergio",
        workspace: "platform-api",
        workspace_path_redacted: true,
      });
      const agentId = String(registered["agent_id"]);
      const reader = invoke(
        client,
        home,
        token,
        "remote",
        "agent",
        "register",
        "--runtime",
        clientLabel === "python" ? "claude-code" : "auto",
        "--handle",
        `${clientLabel}-${relayLabel}-reader`,
      ) as Record<string, unknown>;
      const readerId = String(reader["agent_id"]);
      const agents = invoke(client, home, token, "remote", "agent", "list") as unknown[];
      expect(agents).toHaveLength(2);
      expect(agents).toEqual(
        expect.arrayContaining([
          expect.objectContaining({agent_id: readerId, active: true}),
          expect.objectContaining({agent_id: agentId, active: true}),
        ]),
      );
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "agent",
          "heartbeat",
          "--agent",
          agentId,
          "--status",
          "busy",
        ),
      ).toMatchObject({agent_id: agentId, status: "busy", active: true});

      const blocker = invoke(
        client,
        home,
        token,
        "remote",
        "task",
        "create",
        `Prepare ${clientLabel}-${relayLabel}`,
      ) as Record<string, unknown>;
      const task = invoke(
        client,
        home,
        token,
        "remote",
        "task",
        "create",
        `Ship ${clientLabel}-${relayLabel}`,
        "--owner",
        agentId,
        "--status",
        "in_progress",
        "--progress",
        "20",
        "--blocked-by",
        String(blocker["task_id"]),
      ) as Record<string, unknown>;
      expect(task).toMatchObject({
        project_id: "matrix",
        owner_agent_id: agentId,
        status: "in_progress",
        progress_percent: 20,
        blocked_by: [blocker["task_id"]],
        version: 1,
      });
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "task",
          "update",
          String(task["task_id"]),
          "--status",
          "ready_for_review",
          "--progress",
          "80",
          "--expected-version",
          "1",
        ),
      ).toMatchObject({status: "ready_for_review", progress_percent: 80, version: 2});
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "task",
          "list",
          "--status",
          "ready_for_review",
          "--owner",
          agentId,
          "--limit",
          "10",
        ),
      ).toEqual([expect.objectContaining({task_id: task["task_id"]})]);
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "task",
          "show",
          String(task["task_id"]),
        ),
      ).toMatchObject({task_id: task["task_id"], blocked_by: [blocker["task_id"]]});

      {
        const resourceId = `git-branch:matrix/${clientLabel}-${relayLabel}`;
        const lease = invoke(
          client,
          home,
          token,
          "remote",
          "lease",
          "acquire",
          resourceId,
          "--agent",
          agentId,
          "--mode",
          "exclusive",
          "--ttl",
          "1m",
        ) as Record<string, unknown>;
        expect(lease).toMatchObject({
          project_id: "matrix",
          canonical_resource_id: resourceId,
          holder_agent_id: agentId,
          fencing_epoch: 1,
        });
        expect(
          invoke(client, home, token, "remote", "lease", "list", "--active"),
        ).toEqual([expect.objectContaining({lease_id: lease["lease_id"]})]);
        expect(
          invoke(
            client,
            home,
            token,
            "remote",
            "lease",
            "renew",
            String(lease["lease_id"]),
            "--agent",
            agentId,
            "--fencing-epoch",
            String(lease["fencing_epoch"]),
            "--ttl",
            "2h",
          ),
        ).toMatchObject({ok: true, ttl_seconds: 7_200});
        expect(
          invoke(
            client,
            home,
            token,
            "remote",
            "lease",
            "release",
            String(lease["lease_id"]),
            "--agent",
            agentId,
            "--fencing-epoch",
            String(lease["fencing_epoch"]),
          ),
        ).toMatchObject({ok: true, newly_released: true});
        expect(
          invoke(client, home, token, "remote", "lease", "list", "--active"),
        ).toEqual([]);
      }

      const message = invoke(
        client,
        home,
        token,
        "remote",
        "msg",
        "broadcast",
        `matrix message from ${clientLabel} to ${relayLabel}`,
        "--sender",
        agentId,
        "--type",
        "plan",
      ) as Record<string, unknown>;
      expect(message).toMatchObject({
        sender_agent_id: agentId,
        recipient_agent_id: null,
        audience_policy: "active_agents_at_send",
      });
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "inbox",
          "--agent",
          readerId,
          "--limit",
          "500",
        ),
      ).toMatchObject({
        messages: [expect.objectContaining({message_id: message["message_id"]})],
        page: {returned_count: 1, window_complete: true},
      });
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "msg",
          "ack",
          String(message["message_id"]),
          "--agent",
          readerId,
        ),
      ).toMatchObject({newly_acked: true});
      expect(
        invoke(
          client,
          home,
          token,
          "remote",
          "msg",
          "get",
          String(message["message_id"]),
          "--agent",
          readerId,
        ),
      ).toMatchObject({
        receipt_summary: {acked_count: 1, eligible_agent_count: 1, all_acked: true},
      });

      await relay.stop();
      const database = new Database(relay.databasePath, {readonly: true});
      expect(
        database
          .prepare(
            "SELECT handle, user_name, runtime, workspace, status FROM agents WHERE project_id = ? AND agent_id = ?",
          )
          .get("matrix", agentId),
      ).toEqual({
        handle: `sergio-${clientLabel}-${relayLabel}`,
        user_name: "Sergio",
        runtime: clientLabel === "python" ? "claude-code" : "codex",
        workspace: "platform-api",
        status: "busy",
      });
      expect(
        database
          .prepare("SELECT agent_id FROM message_receipts WHERE message_id = ?")
          .get(message["message_id"]),
      ).toEqual({agent_id: readerId});
      database.close();
    }, PROCESS_MATRIX_TIMEOUT_MS);
  }
});
