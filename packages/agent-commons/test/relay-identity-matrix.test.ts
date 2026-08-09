import Database from "better-sqlite3";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createRelayClient} from "../src/client/index.js";
import {commandManifest} from "../src/cli/manifest.js";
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
const pythonBin = process.env["COMMONS_PYTHON_BIN"];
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
  const waitForExit = async (): Promise<boolean> => {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    return new Promise<boolean>((resolvePromise) => {
      const onExit = (): void => {
        clearTimeout(timer);
        resolvePromise(true);
      };
      const timer = setTimeout(() => {
        child.off("exit", onExit);
        resolvePromise(child.exitCode !== null || child.signalCode !== null);
      }, 2_000);
      child.once("exit", onExit);
      if (child.exitCode !== null || child.signalCode !== null) onExit();
    });
  };
  const stopped = await waitForExit();
  if (stopped) return;
  child.kill("SIGKILL");
  if (!(await waitForExit())) throw new Error(`Relay process ${String(child.pid)} did not exit`);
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
    killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024,
    timeout: PROCESS_MATRIX_TIMEOUT_MS,
  });
  if (result.error !== undefined) {
    throw new Error(
      `${clientRuntime.label} CLI process failed: ${result.error.message}`,
      {cause: result.error},
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `${clientRuntime.label} CLI failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`,
    );
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Record<string, unknown> | Record<string, unknown>[];
}

function waitForNextClockSecond(): void {
  const initialSecond = Math.floor(Date.now() / 1_000);
  const waitArray = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  while (Math.floor(Date.now() / 1_000) === initialSecond) {
    Atomics.wait(waitArray, 0, 0, 25);
  }
}

function normalizedRemoteEvidence(value: unknown, roots: readonly string[]): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.stringify(normalizedRemoteEvidence(JSON.parse(value) as unknown, roots));
      } catch {
        // Ordinary text can resemble JSON without being a persisted JSON value.
      }
    }
    let normalized = value;
    for (const root of roots) normalized = normalized.replaceAll(root, "<matrix-root>");
    return normalized
      .replace(/http:\/\/127\.0\.0\.1:\d+/gu, "<relay-url>")
      .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu, "<timestamp>")
      .replace(/\b\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?\b/gu, "<version>")
      .replace(/\b(agent|lease|msg|req|task|thread)_[0-9a-f]{16}\b/gu, "$1_<id>");
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizedRemoteEvidence(item, roots));
  }
  if (value !== null && typeof value === "object") {
    const intentionalRelayExtensions = new Set([
      "bound_event_cursors",
      "durable_events",
      "event_stream",
      "sse_events",
    ]);
    const dynamicNumbers = new Set([
      "expires_at",
      "last_seen_seconds",
      "latency_ms",
      "previous_expires_at",
    ]);
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !intentionalRelayExtensions.has(key))
        .map(([key, item]) => [
          key,
          dynamicNumbers.has(key) ? `<${key}>` : normalizedRemoteEvidence(item, roots),
        ]),
    );
  }
  return value;
}

function expectValidTemporalEvidence(value: unknown): void {
  const isoKeys = new Set([
    "acked_at",
    "acquired_at",
    "completed_at",
    "created_at",
    "delivered_at",
    "heartbeat_at",
    "last_seen_at",
    "registered_at",
    "released_at",
    "server_time",
    "updated_at",
  ]);
  const epochKeys = new Set(["expires_at", "previous_expires_at"]);
  const durationKeys = new Set(["last_seen_seconds", "latency_ms"]);
  const isoTimestamp = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u;
  if (Array.isArray(value)) {
    for (const item of value) expectValidTemporalEvidence(item);
    return;
  }
  if (value === null || typeof value !== "object") return;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (isoKeys.has(key)) {
      expect(item === null || (typeof item === "string" && isoTimestamp.test(item))).toBe(true);
    }
    if (epochKeys.has(key)) {
      expect(typeof item === "number" && Number.isFinite(item)).toBe(true);
    }
    if (durationKeys.has(key)) {
      expect(typeof item === "number" && Number.isFinite(item) && item >= 0).toBe(true);
    }
    expectValidTemporalEvidence(item);
  }
}

async function successfulRemoteCommandContract(
  clientRuntime: Runtime,
  relayRuntime: Runtime,
): Promise<Record<string, unknown>> {
  const root = makeTemporaryDirectory();
  const token = "matrix-complete-remote-token";
  const relay = await startRelay(relayRuntime, root, token);
  const home = join(root, "client-home");
  const remoteManifestPaths = commandManifest.rows
    .map((row) => row.path)
    .filter((path) => path[0] === "remote");
  const exercisedRows = new Set<string>();
  const invokeRemote = (
    ...argv: string[]
  ): Record<string, unknown> | Record<string, unknown>[] => {
    const matched = remoteManifestPaths
      .filter((path) => path.every((part, index) => argv[index] === part))
      .sort((left, right) => right.length - left.length)[0];
    if (matched === undefined) throw new Error(`unrecognized remote manifest row: ${argv.join(" ")}`);
    exercisedRows.add(matched.join(" "));
    return invoke(clientRuntime, home, token, ...argv);
  };
  const user = invoke(clientRuntime, home, token, "user", "set", "--name", "Sergio");
  const added = invokeRemote(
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
  const status = invokeRemote("remote", "status");
  expect(status).toMatchObject({
    authenticated: {
      features: {
        fenced_release: true,
        fenced_renewal: true,
        inbox_envelope: true,
        message_audience: true,
        message_receipts: true,
        remote_tasks: true,
        sequence_cursor: true,
      },
      ok: true,
      project_id: "matrix",
      protocol_version: 1,
    },
    ok: true,
    project: "matrix",
  });
  const relayFeatures = (
    (status as Record<string, unknown>)["authenticated"] as Record<string, unknown>
  )["features"] as Record<string, unknown>;
  if (relayRuntime.label === "typescript") {
    expect(relayFeatures).toMatchObject({
      bound_event_cursors: true,
      durable_events: true,
      sse_events: true,
    });
  } else {
    expect(relayFeatures).not.toHaveProperty("bound_event_cursors");
    expect(relayFeatures).not.toHaveProperty("durable_events");
    expect(relayFeatures).not.toHaveProperty("sse_events");
  }

  const sender = invokeRemote(
    "remote",
    "agent",
    "register",
    "--runtime",
    "codex",
    "--workspace",
    "/private/matrix/platform-api",
    "--device-name",
    "Matrix Device",
    "--handle",
    "matrix-sender",
    "--contact-code",
    "A7K2Q9",
  ) as Record<string, unknown>;
  waitForNextClockSecond();
  const reader = invokeRemote(
    "remote",
    "agent",
    "register",
    "--runtime",
    "codex",
    "--workspace",
    "/private/matrix/platform-api",
    "--device-name",
    "Matrix Device",
    "--handle",
    "matrix-reader",
    "--contact-code",
    "B8M3R7",
  ) as Record<string, unknown>;
  const senderId = String(sender["agent_id"]);
  const readerId = String(reader["agent_id"]);
  expect(senderId).toMatch(/^agent_[0-9a-f]{16}$/u);
  expect(readerId).toMatch(/^agent_[0-9a-f]{16}$/u);
  expect(senderId).not.toBe(readerId);
  const agents = invokeRemote(
    "remote",
    "agent",
    "list",
  ) as Array<Record<string, unknown>>;
  expect(agents.map((agent) => agent["agent_id"])).toEqual([readerId, senderId]);
  const heartbeat = invokeRemote(
    "remote",
    "agent",
    "heartbeat",
    "--agent",
    senderId,
    "--status",
    "busy",
  );
  expect(heartbeat).toMatchObject({agent_id: senderId, active: true, status: "busy"});

  const blocker = invokeRemote(
    "remote",
    "task",
    "create",
    "Prepare matrix",
    "--status",
    "created",
  ) as Record<string, unknown>;
  const blockerId = String(blocker["task_id"]);
  expect(blockerId).toMatch(/^task_[0-9a-f]{16}$/u);
  const task = invokeRemote(
    "remote",
    "task",
    "create",
    "Ship matrix",
    "--owner",
    senderId,
    "--summary",
    "Complete the remote command matrix",
    "--status",
    "in_progress",
    "--current-step",
    "exercise writes",
    "--next-step",
    "compare evidence",
    "--progress",
    "20",
    "--blocked-by",
    String(blocker["task_id"]),
  ) as Record<string, unknown>;
  const taskId = String(task["task_id"]);
  expect(taskId).toMatch(/^task_[0-9a-f]{16}$/u);
  expect(taskId).not.toBe(blockerId);
  expect(task).toMatchObject({
    blocked_by: [blocker["task_id"]],
    owner_agent_id: senderId,
    task_id: taskId,
  });
  const taskUpdated = invokeRemote(
    "remote",
    "task",
    "update",
    taskId,
    "--status",
    "ready_for_review",
    "--current-step",
    "compare evidence",
    "--next-step",
    "publish result",
    "--progress",
    "80",
    "--expected-version",
    "1",
  ) as Record<string, unknown>;
  expect(taskUpdated).toMatchObject({
    blocked_by: [blockerId],
    owner_agent_id: senderId,
    task_id: taskId,
    version: 2,
  });
  expect(taskUpdated["completed_at"]).toBeNull();
  const taskList = invokeRemote(
    "remote",
    "task",
    "list",
    "--status",
    "ready_for_review",
    "--owner",
    senderId,
    "--limit",
    "10",
  ) as Array<Record<string, unknown>>;
  const taskShown = invokeRemote(
    "remote",
    "task",
    "show",
    taskId,
  ) as Record<string, unknown>;
  expect(taskList).toEqual([expect.objectContaining({task_id: taskId})]);
  expect(taskList[0]?.["completed_at"]).toBeNull();
  expect(taskShown).toMatchObject({
    blocked_by: [blocker["task_id"]],
    owner_agent_id: senderId,
    task_id: taskId,
    version: 2,
  });
  expect(taskShown["completed_at"]).toBeNull();

  const resourceId = "git-branch:matrix/main";
  const lease = invokeRemote(
    "remote",
    "lease",
    "acquire",
    resourceId,
    "--agent",
    senderId,
    "--mode",
    "exclusive",
    "--ttl",
    "1m",
    "--reason",
    "Complete remote matrix",
  ) as Record<string, unknown>;
  const leaseId = String(lease["lease_id"]);
  expect(leaseId).toMatch(/^lease_[0-9a-f]{16}$/u);
  const acquiredExpiresAt = Number(lease["expires_at"]);
  expect(Number.isFinite(acquiredExpiresAt)).toBe(true);
  const fencingEpoch = String(lease["fencing_epoch"]);
  const leaseListActive = invokeRemote(
    "remote",
    "lease",
    "list",
    "--active",
  ) as Array<Record<string, unknown>>;
  expect(leaseListActive).toEqual([
    expect.objectContaining({
      fencing_epoch: lease["fencing_epoch"],
      holder_agent_id: senderId,
      lease_id: leaseId,
      resource_id: resourceId,
      state: "active",
    }),
  ]);
  const leaseRenewed = invokeRemote(
    "remote",
    "lease",
    "renew",
    leaseId,
    "--agent",
    senderId,
    "--fencing-epoch",
    fencingEpoch,
    "--ttl",
    "2h",
  );
  const leaseReleased = invokeRemote(
    "remote",
    "lease",
    "release",
    leaseId,
    "--agent",
    senderId,
    "--fencing-epoch",
    fencingEpoch,
  );
  const renewedLease = leaseRenewed as Record<string, unknown>;
  const renewedExpiresAt = Number(renewedLease["expires_at"]);
  expect(leaseRenewed).toMatchObject({
    fencing_epoch: lease["fencing_epoch"],
    lease_id: leaseId,
    ok: true,
    ttl_seconds: 7_200,
  });
  expect(renewedLease["previous_expires_at"]).toBe(acquiredExpiresAt);
  expect(renewedExpiresAt).toBeGreaterThan(acquiredExpiresAt);
  expect(leaseReleased).toMatchObject({
    lease_id: leaseId,
    newly_released: true,
    ok: true,
    state: "released",
  });
  const leaseListFinal = invokeRemote(
    "remote",
    "lease",
    "list",
  ) as Array<Record<string, unknown>>;
  expect(leaseListFinal).toEqual([
    expect.objectContaining({
      fencing_epoch: lease["fencing_epoch"],
      holder_agent_id: senderId,
      lease_id: leaseId,
      resource_id: resourceId,
      state: "released",
    }),
  ]);
  expect(leaseListFinal[0]?.["expires_at"]).toBe(renewedExpiresAt);
  expect(leaseListFinal[0]?.["released_at"]).toMatch(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u,
  );

  const direct = invokeRemote(
    "remote",
    "msg",
    "send",
    "B8M3R7",
    "Direct coordination",
    "--sender",
    senderId,
    "--type",
    "status",
  ) as Record<string, unknown>;
  const directMessageId = String(direct["message_id"]);
  const directThreadId = String(direct["thread_id"]);
  expect(directMessageId).toMatch(/^msg_[0-9a-f]{16}$/u);
  expect(directThreadId).toMatch(/^thread_[0-9a-f]{16}$/u);
  expect(direct).toMatchObject({
    acked_at: null,
    audience_policy: "direct_recipient",
    recipient_agent_id: readerId,
    sender_agent_id: senderId,
  });
  waitForNextClockSecond();
  const broadcast = invokeRemote(
    "remote",
    "msg",
    "broadcast",
    "Project coordination",
    "--sender",
    senderId,
    "--type",
    "plan",
  ) as Record<string, unknown>;
  const broadcastMessageId = String(broadcast["message_id"]);
  const broadcastThreadId = String(broadcast["thread_id"]);
  expect(broadcastMessageId).toMatch(/^msg_[0-9a-f]{16}$/u);
  expect(broadcastThreadId).toMatch(/^thread_[0-9a-f]{16}$/u);
  expect(broadcastMessageId).not.toBe(directMessageId);
  expect(broadcastThreadId).not.toBe(directThreadId);
  expect(broadcast).toMatchObject({
    acked_at: null,
    audience_policy: "active_agents_at_send",
    recipient_agent_id: null,
    sender_agent_id: senderId,
  });
  const messageInbox = invokeRemote(
    "remote",
    "msg",
    "inbox",
    "--agent",
    readerId,
    "--limit",
    "10",
  ) as Record<string, unknown>;
  const inboxAlias = invokeRemote(
    "remote",
    "inbox",
    "--agent",
    readerId,
    "--limit",
    "10",
  ) as Record<string, unknown>;
  expect(inboxAlias).toEqual(messageInbox);
  const inboxMessages = messageInbox["messages"] as Array<Record<string, unknown>>;
  expect(inboxMessages.map((message) => message["message_id"])).toEqual([
    broadcast["message_id"],
    direct["message_id"],
  ]);
  expect(inboxMessages.every((message) => message["acked_at"] === null)).toBe(true);
  const messageAcked = invokeRemote(
    "remote",
    "msg",
    "ack",
    String(direct["message_id"]),
    "--agent",
    readerId,
  ) as Record<string, unknown>;
  const messageShown = invokeRemote(
    "remote",
    "msg",
    "get",
    String(direct["message_id"]),
    "--agent",
    readerId,
  ) as Record<string, unknown>;
  expect(messageAcked).toMatchObject({message_id: direct["message_id"], newly_acked: true});
  const acknowledgedAt = String(messageAcked["acked_at"]);
  expect(acknowledgedAt).toMatch(
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z$/u,
  );
  expect(messageShown).toMatchObject({
    acked_at: acknowledgedAt,
    message_id: direct["message_id"],
    recipient_agent_id: readerId,
    sender_agent_id: senderId,
    thread_id: directThreadId,
    receipt_summary: {acked_count: 1, eligible_agent_count: 1, all_acked: true},
    receipts: [expect.objectContaining({agent_id: readerId, acked_at: acknowledgedAt})],
  });
  expect([...exercisedRows].sort()).toEqual(
    remoteManifestPaths.map((path) => path.join(" ")).sort(),
  );

  await relay.stop();
  const database = new Database(relay.databasePath, {readonly: true});
  let persisted: Record<string, unknown>;
  try {
    persisted = {
      counts: Object.fromEntries(
        ["agents", "tasks", "task_dependencies", "messages", "message_audience", "message_receipts", "leases"]
          .map((table) => [
            table,
            Number(database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()),
          ]),
      ),
      agents: database
        .prepare(
          `SELECT agent_id, handle, contact_code, user_name, runtime, host, workspace, status
             FROM agents WHERE project_id = ? ORDER BY registered_at DESC`,
        )
        .all("matrix"),
      tasks: database
        .prepare(
          `SELECT task_id, title, summary, owner_agent_id, status, current_step, next_step,
                  progress_percent, version, completed_at
             FROM tasks WHERE project_id = ? ORDER BY title`,
        )
        .all("matrix"),
      dependencies: database
        .prepare(
          `SELECT task_id, blocked_by_task_id FROM task_dependencies
            WHERE project_id = ? ORDER BY task_id, blocked_by_task_id`,
        )
        .all("matrix"),
      messages: database
        .prepare(
          `SELECT message_id, thread_id, sender_agent_id, recipient_agent_id, message_type,
                  audience_policy, body, acked_at
             FROM messages WHERE project_id = ? ORDER BY created_at DESC`,
        )
        .all("matrix"),
      audience: database
        .prepare(
          "SELECT message_id, agent_id, delivered_at FROM message_audience ORDER BY message_id, agent_id",
        )
        .all(),
      receipts: database
        .prepare(
          "SELECT message_id, agent_id, acked_at FROM message_receipts ORDER BY message_id, agent_id",
        )
        .all(),
      leases: database
        .prepare(
          `SELECT lease_id, resource_id, canonical_resource_id, mode, holder_agent_id,
                  reason, state, fencing_epoch, acquired_at, expires_at, released_at
             FROM leases WHERE project_id = ? ORDER BY acquired_at DESC`,
        )
        .all("matrix"),
    };
  } finally {
    database.close();
  }
  expect(persisted["counts"]).toEqual({
    agents: 2,
    leases: 1,
    message_audience: 2,
    message_receipts: 1,
    messages: 2,
    task_dependencies: 1,
    tasks: 2,
  });
  expect(persisted["agents"]).toEqual([
    expect.objectContaining({agent_id: readerId, contact_code: "B8M3R7"}),
    expect.objectContaining({agent_id: senderId, contact_code: "A7K2Q9", status: "busy"}),
  ]);
  expect(persisted["tasks"]).toEqual(expect.arrayContaining([
    expect.objectContaining({completed_at: null, task_id: blockerId}),
    expect.objectContaining({
      completed_at: null,
      owner_agent_id: senderId,
      task_id: taskId,
      version: 2,
    }),
  ]));
  expect(persisted["dependencies"]).toEqual([
    {blocked_by_task_id: blockerId, task_id: taskId},
  ]);
  expect(persisted["messages"]).toEqual([
    expect.objectContaining({
      acked_at: null,
      message_id: broadcastMessageId,
      sender_agent_id: senderId,
    }),
    expect.objectContaining({
      acked_at: acknowledgedAt,
      message_id: directMessageId,
      recipient_agent_id: readerId,
      sender_agent_id: senderId,
    }),
  ]);
  expect(persisted["audience"]).toEqual(expect.arrayContaining([
    expect.objectContaining({agent_id: readerId, message_id: broadcastMessageId}),
    expect.objectContaining({agent_id: readerId, message_id: directMessageId}),
  ]));
  expect(persisted["receipts"]).toEqual([
    {acked_at: acknowledgedAt, agent_id: readerId, message_id: directMessageId},
  ]);
  expect(persisted["leases"]).toEqual([
    expect.objectContaining({
      holder_agent_id: senderId,
      lease_id: leaseId,
      resource_id: resourceId,
      expires_at: renewedExpiresAt,
      state: "released",
    }),
  ]);

  const evidence = {
    user,
    added,
    status,
    sender,
    reader,
    agents,
    heartbeat,
    blocker,
    task,
    task_updated: taskUpdated,
    task_list: taskList,
    task_shown: taskShown,
    lease,
    lease_list_active: leaseListActive,
    lease_renewed: leaseRenewed,
    lease_released: leaseReleased,
    lease_list_final: leaseListFinal,
    direct,
    broadcast,
    message_inbox: messageInbox,
    inbox_alias: inboxAlias,
    message_acked: messageAcked,
    message_shown: messageShown,
    persisted,
  };
  expectValidTemporalEvidence(evidence);
  return normalizedRemoteEvidence(evidence, [root, home]) as Record<string, unknown>;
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
      killSignal: "SIGKILL",
      timeout: PROCESS_MATRIX_TIMEOUT_MS,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(0);
    expect(result.stderr).toBe("");
    expect(JSON.parse(result.stdout)).toEqual({version: "0.4.0"});

    const packageDigest = spawnSync(
      pythonBin ?? join(dirname(oracle.command), "python"),
      [
        "-c",
        `from hashlib import sha256
from pathlib import Path
import commons
root = Path(commons.__file__).parent
digest = sha256()
for path in sorted(root.rglob("*.py")):
    digest.update(path.relative_to(root).as_posix().encode())
    digest.update(b"\\0")
    digest.update(path.read_bytes())
    digest.update(b"\\0")
print(digest.hexdigest())`,
      ],
      {encoding: "utf8", killSignal: "SIGKILL", timeout: PROCESS_MATRIX_TIMEOUT_MS},
    );
    if (packageDigest.error !== undefined) {
      throw new Error(
        `unable to inspect frozen Python package; set COMMONS_PYTHON_BIN to its interpreter: ${packageDigest.error.message}`,
        {cause: packageDigest.error},
      );
    }
    expect(packageDigest.status).toBe(0);
    expect(packageDigest.stderr).toBe("");
    expect(packageDigest.stdout.trim()).toBe(
      "528bec3f7a108d8c32677e2b2dacdb8c970ac919b687a0d81758037dc142b9cd",
    );
  });

  it("matches every successful remote CLI row across both client and Relay runtimes", async () => {
    const baseline = await successfulRemoteCommandContract(runtime("python"), runtime("python"));
    expect(await successfulRemoteCommandContract(runtime("typescript"), runtime("python"))).toEqual(
      baseline,
    );
    expect(await successfulRemoteCommandContract(runtime("python"), runtime("typescript"))).toEqual(
      baseline,
    );
    expect(
      await successfulRemoteCommandContract(runtime("typescript"), runtime("typescript")),
    ).toEqual(baseline);
  }, 120_000);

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
