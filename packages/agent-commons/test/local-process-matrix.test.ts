import Database from "better-sqlite3";
import {spawnSync} from "node:child_process";
import {existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createFilesystemBoard} from "../src/board/index.js";
import {createCommonsPaths, createIdentityProfileStore} from "../src/config/index.js";
import {createLocalCoordinator} from "../src/local/index.js";
import {openLocalStore} from "../src/storage/index.js";

interface Runtime {
  label: "python" | "typescript";
  command: string;
  prefix: string[];
}

interface Invocation {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const PROCESS_MATRIX_TIMEOUT_MS = 15_000;
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-process-matrix-"));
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

function invoke(runtimeValue: Runtime, home: string, ...argv: string[]): Invocation {
  const separatorIndex = argv.indexOf("--");
  const normalizedArgv = separatorIndex === -1
    ? [...argv, "--json"]
    : [...argv.slice(0, separatorIndex), "--json", ...argv.slice(separatorIndex)];
  const result = spawnSync(
    runtimeValue.command,
    [...runtimeValue.prefix, ...normalizedArgv],
    {
      cwd: home,
      encoding: "utf8",
      env: {...process.env, COMMONS_HOME: home},
    },
  );
  if (result.error) throw result.error;
  return {
    exitCode: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

function invokeJson<T = Record<string, unknown>>(
  runtimeValue: Runtime,
  home: string,
  ...argv: string[]
): T {
  const result = invoke(runtimeValue, home, ...argv);
  if (result.exitCode !== 0) {
    throw new Error(
      `${runtimeValue.label} CLI failed (${String(result.exitCode)}): ${result.stdout}\n${result.stderr}`,
    );
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as T;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const matrixDescribe = pythonCli ? describe : describe.skip;

matrixDescribe("Python 0.4 and TypeScript local process interoperability", () => {
  it("shares guarded operation and released lease state in both directions", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");
    invokeJson(typescript, home, "scope", "enroll", "--workspace", home, "--mode", "local");
    invokeJson(python, home, "user", "set", "--name", "Sergio");
    const agent = invokeJson<{agent_id: string}>(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "mixed-wrapper",
    );

    const typescriptRun = invoke(
      typescript,
      home,
      "run",
      "--resource",
      "server:fixture/mixed-wrapper",
      "--agent",
      agent.agent_id,
      "--",
      process.execPath,
      "-e",
      "process.stdout.write('typescript-child')",
    );
    expect(typescriptRun.exitCode).toBe(0);
    expect(JSON.parse(typescriptRun.stdout)).toMatchObject({
      exit_code: 0,
      stdout: "typescript-child",
    });
    expect(invokeJson(python, home, "lease", "list", "--active")).toEqual([]);
    expect(invokeJson(python, home, "audit", "verify")).toMatchObject({ok: true});

    const pythonRun = invoke(
      python,
      home,
      "run",
      "--resource",
      "db:fixture/mixed-wrapper",
      "--mode",
      "maintenance",
      "--agent",
      agent.agent_id,
      "--",
      process.execPath,
      "-e",
      "process.stderr.write('python-child');process.exit(9)",
    );
    expect(pythonRun.exitCode).toBe(9);
    expect(JSON.parse(pythonRun.stdout)).toMatchObject({
      exit_code: 9,
      stderr: "python-child",
    });
    expect(invokeJson(typescript, home, "lease", "list", "--active")).toEqual([]);
    expect(invokeJson(typescript, home, "audit", "verify")).toMatchObject({ok: true});

    const database = new Database(paths.localDatabase, {readonly: true});
    expect(
      database
        .prepare("SELECT state, exit_code FROM operations ORDER BY started_at, rowid")
        .all(),
    ).toEqual([
      {state: "completed", exit_code: 0},
      {state: "failed", exit_code: 9},
    ]);
    database.close();
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("matches bootstrap, status, watch-once, and Board process behavior", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");

    expect(invokeJson(typescript, home, "init")).toEqual({
      ok: true,
      config: paths.config,
    });
    expect(invokeJson(python, home, "init")).toEqual({
      ok: true,
      config: paths.config,
    });
    expect(invokeJson(typescript, home, "board", "path")).toEqual(
      invokeJson(python, home, "board", "path"),
    );
    invokeJson(python, home, "user", "set", "--name", "Sergio");
    invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "system-matrix",
      "--task",
      "Compare local system commands",
    );

    const pythonStatus = invokeJson<Record<string, unknown>>(python, home, "status");
    const typescriptStatus = invokeJson<Record<string, unknown>>(typescript, home, "status");
    expect({...typescriptStatus, version: undefined}).toEqual({...pythonStatus, version: undefined});
    rmSync(join(paths.board, "status.json"));
    const watched = invokeJson<Record<string, unknown>>(typescript, home, "watch", "--once");
    expect({...watched, version: undefined}).toEqual({...pythonStatus, version: undefined});
    expect(existsSync(join(paths.board, "status.json"))).toBe(true);
    expect(invokeJson(typescript, home, "board", "sync")).toEqual(
      invokeJson(python, home, "board", "sync"),
    );
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("reconciles Python outbox events across TypeScript restarts without duplicate Board audit", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");

    invokeJson(python, home, "user", "set", "--name", "Sergio");
    const task = invokeJson(python, home, "task", "create", "Recover after restart");
    const taskId = String(task["task_id"]);
    rmSync(paths.board, {force: true, recursive: true});

    const firstStore = openLocalStore({paths});
    const firstCoordinator = createLocalCoordinator({
      store: firstStore,
      identity: createIdentityProfileStore({paths}),
      board: createFilesystemBoard({paths}),
    });
    expect(firstCoordinator.reconcileBoard()).toMatchObject({
      cursor: 1,
      pending_before: 1,
      delivered: 1,
    });
    firstStore.close();

    invokeJson(
      python,
      home,
      "task",
      "update",
      taskId,
      "--status",
      "in_progress",
      "--summary",
      "Python resumed after TypeScript reconciliation",
    );
    rmSync(join(paths.board, "status.json"), {force: true});
    rmSync(join(paths.board, "tasks", `${taskId}.json`), {force: true});

    const restartedStore = openLocalStore({paths});
    const restartedCoordinator = createLocalCoordinator({
      store: restartedStore,
      identity: createIdentityProfileStore({paths}),
      board: createFilesystemBoard({paths}),
    });
    expect(restartedCoordinator.reconcileBoard()).toMatchObject({
      cursor: 2,
      pending_before: 1,
      delivered: 1,
    });
    expect(restartedCoordinator.reconcileBoard()).toMatchObject({
      cursor: 2,
      pending_before: 0,
      delivered: 0,
    });
    restartedStore.close();

    expect(
      JSON.parse(readFileSync(join(paths.board, "tasks", `${taskId}.json`), "utf8")),
    ).toMatchObject({
      task_id: taskId,
      status: "in_progress",
      summary: "Python resumed after TypeScript reconciliation",
    });
    expect(readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8").trim().split("\n"))
      .toHaveLength(2);
    expect(invokeJson(python, home, "audit", "verify")).toEqual({
      ok: true,
      checked: 2,
      errors: [],
    });
    const database = new Database(paths.localDatabase, {readonly: true});
    expect(database.prepare("SELECT COUNT(*) FROM event_outbox WHERE delivered_at IS NULL").pluck().get())
      .toBe(0);
    database.close();
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("alternates writers against one SQLite database and filesystem Board", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");

    expect(invokeJson(python, home, "user", "set", "--name", "Sergio")).toMatchObject({
      configured: true,
      name: "Sergio",
      slug: "sergio",
    });
    expect(invokeJson(typescript, home, "user", "show")).toMatchObject({
      configured: true,
      name: "Sergio",
      slug: "sergio",
    });

    const pythonAgent = invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "python-holder",
    );
    const typescriptAgent = invokeJson(
      typescript,
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "typescript-contender",
    );
    const pythonAgentId = String(pythonAgent["agent_id"]);
    const typescriptAgentId = String(typescriptAgent["agent_id"]);
    expect(invokeJson<unknown[]>(python, home, "agent", "list")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: pythonAgentId}),
        expect.objectContaining({agent_id: typescriptAgentId}),
      ]),
    );
    expect(invokeJson<unknown[]>(typescript, home, "agent", "list")).toHaveLength(2);

    const task = invokeJson(
      python,
      home,
      "task",
      "create",
      "Run the compatibility migration",
      "--owner",
      pythonAgentId,
    );
    const taskId = String(task["task_id"]);
    expect(invokeJson(typescript, home, "task", "show", taskId)).toMatchObject({
      task_id: taskId,
      status: "created",
      owner_agent_id: pythonAgentId,
    });
    expect(
      invokeJson(typescript, home, "task", "claim", taskId, "--summary", "TypeScript claimed it."),
    ).toMatchObject({status: "claimed", summary: "TypeScript claimed it."});
    expect(
      invokeJson(
        python,
        home,
        "task",
        "block",
        taskId,
        "--reason",
        "The shared staging slot is busy.",
      ),
    ).toMatchObject({status: "blocked", summary: "The shared staging slot is busy."});
    expect(
      invokeJson(
        typescript,
        home,
        "task",
        "update",
        taskId,
        "--status",
        "awaiting_external_approval",
        "--summary",
        "Owner transferred across runtimes.",
        "--owner",
        typescriptAgentId,
      ),
    ).toMatchObject({
      status: "awaiting_external_approval",
      owner_agent_id: typescriptAgentId,
    });
    expect(
      invokeJson(python, home, "task", "complete", taskId, "--summary", "Python completed it."),
    ).toMatchObject({
      status: "completed",
      owner_agent_id: typescriptAgentId,
      summary: "Python completed it.",
    });
    expect(
      invokeJson(typescript, home, "task", "cancel", taskId, "--reason", "Fixture cleanup."),
    ).toMatchObject({
      status: "cancelled",
      owner_agent_id: typescriptAgentId,
      summary: "Fixture cleanup.",
    });
    expect(invokeJson<unknown[]>(python, home, "task", "list")).toEqual([
      expect.objectContaining({task_id: taskId, status: "cancelled"}),
    ]);

    const planV1Path = join(home, "plan-v1.md");
    const planV2Path = join(home, "plan-v2.md");
    const planV3Path = join(home, "plan-v3.md");
    writeFileSync(planV1Path, "alpha\nbeta\ngamma\n", "utf8");
    writeFileSync(planV2Path, "alpha\nbeta changed\ngamma\n", "utf8");
    writeFileSync(planV3Path, "tail without newline", "utf8");
    const planV1 = invokeJson(
      python,
      home,
      "plan",
      "publish",
      "--task",
      taskId,
      "--summary",
      "First",
      "--file",
      planV1Path,
      "--agent",
      pythonAgentId,
    );
    const planV2 = invokeJson(
      typescript,
      home,
      "plan",
      "publish",
      "--task",
      taskId,
      "--summary",
      "Second",
      "--file",
      planV2Path,
      "--agent",
      typescriptAgentId,
    );
    expect(planV1).toMatchObject({task_id: taskId, version: 1});
    expect(planV2).toMatchObject({task_id: taskId, version: 2});
    expect(invokeJson<unknown[]>(python, home, "plan", "show", "--task", taskId)).toEqual([
      expect.objectContaining({plan_id: planV1["plan_id"], version: 1}),
      expect.objectContaining({plan_id: planV2["plan_id"], version: 2}),
    ]);
    expect(
      invokeJson(typescript, home, "plan", "diff", "--task", taskId, "--from", "1", "--to", "2"),
    ).toEqual(
      invokeJson(python, home, "plan", "diff", "--task", taskId, "--from", "1", "--to", "2"),
    );
    const planV3 = invokeJson(
      typescript,
      home,
      "plan",
      "publish",
      "--task",
      taskId,
      "--file",
      planV3Path,
      "--agent",
      typescriptAgentId,
    );
    expect(planV3).toMatchObject({task_id: taskId, version: 3});
    expect(
      invokeJson(typescript, home, "plan", "diff", "--task", taskId, "--from", "2", "--to", "3"),
    ).toEqual(
      invokeJson(python, home, "plan", "diff", "--task", taskId, "--from", "2", "--to", "3"),
    );

    const directMessage = invokeJson(
      python,
      home,
      "msg",
      "send",
      typescriptAgentId,
      "Python sent token=matrix-secret",
      "--sender",
      pythonAgentId,
      "--task",
      taskId,
      "--type",
      "question",
    );
    const directMessageId = String(directMessage["message_id"]);
    expect(directMessage).toMatchObject({redacted: true});
    expect(invokeJson(typescript, home, "msg", "read", directMessageId)).toMatchObject({
      sender_agent_id: pythonAgentId,
      recipient_agent_id: typescriptAgentId,
      task_id: taskId,
      message_type: "question",
      body: "Python sent token=[REDACTED]",
      untrusted: true,
    });
    const broadcastMessage = invokeJson(
      typescript,
      home,
      "msg",
      "broadcast",
      "TypeScript hid AKIA1234567890ABCDEF",
      "--sender",
      typescriptAgentId,
      "--task",
      taskId,
    );
    const broadcastMessageId = String(broadcastMessage["message_id"]);
    expect(broadcastMessage).toMatchObject({redacted: true});
    expect(invokeJson<unknown[]>(python, home, "inbox", "--agent", typescriptAgentId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({message_id: directMessageId}),
        expect.objectContaining({
          message_id: broadcastMessageId,
          body: "TypeScript hid [REDACTED]",
        }),
      ]),
    );
    const replyMessage = invokeJson(
      typescript,
      home,
      "msg",
      "reply",
      directMessageId,
      "Reply password=matrix-reply",
      "--sender",
      typescriptAgentId,
    );
    const replyMessageId = String(replyMessage["message_id"]);
    expect(invokeJson(python, home, "msg", "read", replyMessageId)).toMatchObject({
      thread_id: directMessage["thread_id"],
      task_id: taskId,
      sender_agent_id: typescriptAgentId,
      recipient_agent_id: pythonAgentId,
      message_type: "answer",
      body: "Reply password=[REDACTED]",
    });
    expect(invokeJson(python, home, "msg", "ack", directMessageId)).toEqual({
      ok: true,
      message_id: directMessageId,
    });
    expect(invokeJson(typescript, home, "msg", "read", directMessageId)).toMatchObject({
      acked_at: expect.any(String),
    });
    expect(invokeJson(typescript, home, "msg", "inbox")).toEqual(
      invokeJson(python, home, "msg", "inbox"),
    );

    expect(
      invokeJson(python, home, "resource", "alias", "add", "staging", "env:matrix/staging"),
    ).toEqual({alias: "staging", canonical_id: "env:matrix/staging"});
    expect(invokeJson(typescript, home, "resource", "show", "STAGING")).toMatchObject({
      canonical_id: "env:matrix/staging",
      aliases: [{alias: "staging", canonical_id: "env:matrix/staging"}],
    });

    const firstLease = invokeJson(
      python,
      home,
      "lease",
      "acquire",
      "env:matrix/staging",
      "--mode",
      "exclusive",
      "--ttl",
      "30m",
      "--reason",
      "Python deploy",
      "--agent",
      pythonAgentId,
    );
    expect(firstLease).toMatchObject({
      holder_agent_id: pythonAgentId,
      fencing_epoch: 1,
      resource_id: "env:matrix/staging",
    });
    expect(invokeJson<unknown[]>(typescript, home, "lease", "active")).toEqual([
      expect.objectContaining({lease_id: firstLease["lease_id"], fencing_epoch: 1}),
    ]);

    const denied = invoke(
      typescript,
      home,
      "lease",
      "acquire",
      "STAGING",
      "--mode",
      "exclusive",
      "--agent",
      typescriptAgentId,
    );
    expect(denied.exitCode).toBe(2);
    expect(denied.stderr).toBe("");
    expect(JSON.parse(denied.stdout)).toMatchObject({
      error_code: "policy_denied",
      error_source: "commons-policy",
      details: {
        holder_agent_id: pythonAgentId,
        holder_lease_id: firstLease["lease_id"],
      },
    });
    expect(invokeJson(python, home, "lease", "conflicts", "staging", "--mode", "exclusive"))
      .toMatchObject({
        conflicts: [expect.objectContaining({lease_id: firstLease["lease_id"]})],
      });

    const staleTypescriptRenewal = invoke(
      typescript,
      home,
      "lease",
      "renew",
      String(firstLease["lease_id"]),
      "--ttl",
      "2h",
      "--agent",
      pythonAgentId,
      "--fencing-epoch",
      "2",
    );
    expect(staleTypescriptRenewal.exitCode).toBe(2);
    expect(JSON.parse(staleTypescriptRenewal.stdout)).toMatchObject({
      error_code: "stale_fencing_epoch",
      error_source: "commons-policy",
    });
    expect(
      invokeJson(
        typescript,
        home,
        "lease",
        "renew",
        String(firstLease["lease_id"]),
        "--ttl",
        "2h",
        "--agent",
        pythonAgentId,
        "--fencing-epoch",
        "1",
      ),
    ).toMatchObject({ok: true, lease_id: firstLease["lease_id"]});
    expect(
      invokeJson(
        python,
        home,
        "lease",
        "release",
        String(firstLease["lease_id"]),
        "--agent",
        pythonAgentId,
        "--fencing-epoch",
        "1",
      ),
    ).toEqual({ok: true, lease_id: firstLease["lease_id"]});

    const successor = invokeJson(
      typescript,
      home,
      "lease",
      "acquire",
      "staging",
      "--mode",
      "exclusive",
      "--agent",
      typescriptAgentId,
    );
    expect(successor).toMatchObject({
      holder_agent_id: typescriptAgentId,
      fencing_epoch: 2,
      resource_id: "staging",
    });
    expect(invokeJson(python, home, "resource", "show", "env:matrix/staging")).toMatchObject({
      leases: expect.arrayContaining([
        expect.objectContaining({lease_id: successor["lease_id"], fencing_epoch: 2}),
      ]),
    });
    const stalePythonRelease = invoke(
      python,
      home,
      "lease",
      "release",
      String(successor["lease_id"]),
      "--agent",
      typescriptAgentId,
      "--fencing-epoch",
      "1",
    );
    expect(stalePythonRelease.exitCode).toBe(2);
    expect(JSON.parse(stalePythonRelease.stdout)).toMatchObject({
      error_code: "policy_denied",
      error_source: "commons-policy",
    });
    expect(
      invokeJson(
        python,
        home,
        "lease",
        "force-release",
        String(successor["lease_id"]),
        "--reason",
        "Compatibility fixture cleanup",
        "--agent",
        pythonAgentId,
      ),
    ).toEqual({
      ok: true,
      lease_id: successor["lease_id"],
      reason: "Compatibility fixture cleanup",
    });
    expect(invokeJson<unknown[]>(typescript, home, "lease", "list", "--active")).toEqual([]);

    expect(
      JSON.parse(
        readFileSync(join(paths.board, "leases", `${String(successor["lease_id"])}.json`), "utf8"),
      ),
    ).toMatchObject({state: "force_released", fencing_epoch: 2});
    expect(JSON.parse(readFileSync(join(paths.board, "status.json"), "utf8"))).toMatchObject({
      active_leases: [],
      tasks: [expect.objectContaining({task_id: taskId, status: "cancelled"})],
    });
    expect(
      JSON.parse(readFileSync(join(paths.board, "tasks", `${taskId}.json`), "utf8")),
    ).toMatchObject({
      task_id: taskId,
      status: "cancelled",
      owner_agent_id: typescriptAgentId,
    });
    expect(
      JSON.parse(readFileSync(join(paths.board, "plans", `${String(planV3["plan_id"])}.json`), "utf8")),
    ).toMatchObject({task_id: taskId, version: 3, created_by: typescriptAgentId});
    expect(
      JSON.parse(
        readFileSync(
          join(paths.board, "inbox", typescriptAgentId, `${directMessageId}.json`),
          "utf8",
        ),
      ),
    ).toMatchObject({message_id: directMessageId, acked_at: expect.any(String)});
    expect(
      JSON.parse(
        readFileSync(
          join(paths.board, "inbox", "broadcast", `${broadcastMessageId}.json`),
          "utf8",
        ),
      ),
    ).toMatchObject({message_id: broadcastMessageId, recipient_agent_id: null});
    const auditTypes = readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes).toEqual(
      expect.arrayContaining([
        "resource.alias_added",
        "task.created",
        "task.updated",
        "plan.published",
        "message.sent",
        "message.acked",
        "lease.granted",
        "lease.denied",
        "lease.renewed",
        "lease.released",
        "lease.force_released",
      ]),
    );

    const database = new Database(paths.localDatabase, {readonly: true});
    expect(database.prepare("SELECT COUNT(*) AS count FROM agents").get()).toEqual({count: 2});
    expect(
      database
        .prepare("SELECT status, owner_agent_id, summary FROM tasks WHERE task_id = ?")
        .get(taskId),
    ).toEqual({
      status: "cancelled",
      owner_agent_id: typescriptAgentId,
      summary: "Fixture cleanup.",
    });
    expect(
      database
        .prepare("SELECT version, created_by FROM plans WHERE task_id = ? ORDER BY version")
        .all(taskId),
    ).toEqual([
      {version: 1, created_by: pythonAgentId},
      {version: 2, created_by: typescriptAgentId},
      {version: 3, created_by: typescriptAgentId},
    ]);
    expect(database.prepare("SELECT COUNT(*) AS count FROM message_threads").get()).toEqual({count: 2});
    expect(
      database
        .prepare("SELECT thread_id, task_id, message_type FROM messages WHERE message_id = ?")
        .get(replyMessageId),
    ).toEqual({
      thread_id: directMessage["thread_id"],
      task_id: taskId,
      message_type: "answer",
    });
    expect(
      database
        .prepare("SELECT alias, canonical_id FROM resource_aliases ORDER BY alias")
        .all(),
    ).toEqual([{alias: "staging", canonical_id: "env:matrix/staging"}]);
    expect(
      database
        .prepare("SELECT fencing_epoch, state FROM leases ORDER BY fencing_epoch")
        .all(),
    ).toEqual([
      {fencing_epoch: 1, state: "released"},
      {fencing_epoch: 2, state: "force_released"},
    ]);
    database.close();
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("keeps additive audience and receipt state across Python initialization and writes", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");

    invokeJson(python, home, "user", "set", "--name", "Sergio");
    const sender = invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "receipt-sender",
    );
    const reader = invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "receipt-reader",
    );
    const senderId = String(sender["agent_id"]);
    const readerId = String(reader["agent_id"]);

    const typescriptBroadcast = invokeJson(
      typescript,
      home,
      "msg",
      "broadcast",
      "TypeScript active audience",
      "--sender",
      senderId,
    );
    const typescriptBroadcastId = String(typescriptBroadcast["message_id"]);
    const pythonView = invokeJson(python, home, "msg", "read", typescriptBroadcastId);
    expect(pythonView).toMatchObject({
      message_id: typescriptBroadcastId,
      recipient_agent_id: null,
      body: "TypeScript active audience",
    });
    expect(pythonView).not.toHaveProperty("audience_policy");

    const pythonDirect = invokeJson(
      python,
      home,
      "msg",
      "send",
      readerId,
      "Python direct after migration",
      "--sender",
      senderId,
    );
    const pythonBroadcast = invokeJson(
      python,
      home,
      "msg",
      "broadcast",
      "Python broadcast after migration",
      "--sender",
      senderId,
    );
    const pythonDirectId = String(pythonDirect["message_id"]);
    const pythonBroadcastId = String(pythonBroadcast["message_id"]);

    invokeJson(python, home, "msg", "ack", typescriptBroadcastId);
    invokeJson(python, home, "msg", "ack", pythonDirectId);
    invokeJson(python, home, "msg", "ack", pythonBroadcastId);
    for (const messageId of [typescriptBroadcastId, pythonDirectId, pythonBroadcastId]) {
      expect(invokeJson(typescript, home, "msg", "get", messageId)).toMatchObject({
        message_id: messageId,
        receipt_summary: {
          eligible_agent_count: 1,
          acked_count: 1,
          all_acked: true,
        },
      });
    }
    expect(
      invokeJson(typescript, home, "msg", "inbox", "--agent", readerId, "--unread-only", "--envelope"),
    ).toMatchObject({messages: [], page: {window_complete: true}});

    const database = new Database(paths.localDatabase, {readonly: true});
    expect(database.prepare("SELECT value FROM schema_meta WHERE key = ?").pluck().get("schema_version"))
      .toBe("1");
    expect(
      database
        .prepare("SELECT value FROM schema_meta WHERE key = ?")
        .pluck()
        .get("typescript_schema_version"),
    ).toBe("1");
    expect(
      database
        .prepare("SELECT COUNT(*) FROM message_audience WHERE agent_id = ?")
        .pluck()
        .get(readerId),
    ).toBe(3);
    expect(
      database
        .prepare("SELECT COUNT(*) FROM message_receipts WHERE agent_id = ?")
        .pluck()
        .get(readerId),
    ).toBe(3);
    database.close();
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("round-trips task context through alternating Python and TypeScript processes", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");
    const summaryPath = join(home, "typescript-context.md");
    writeFileSync(summaryPath, "TypeScript password=matrix-context", "utf8");

    invokeJson(python, home, "user", "set", "--name", "Sergio");
    const pythonAgent = invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "python-context",
    );
    const typescriptAgent = invokeJson(
      typescript,
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "typescript-context",
    );
    const pythonAgentId = String(pythonAgent["agent_id"]);
    const typescriptAgentId = String(typescriptAgent["agent_id"]);
    const task = invokeJson(
      python,
      home,
      "task",
      "create",
      "Exchange context across runtimes",
      "--owner",
      pythonAgentId,
    );
    const taskId = String(task["task_id"]);

    const pythonContext = invokeJson(
      python,
      home,
      "context",
      "publish",
      "--task",
      taskId,
      "--summary",
      "Python token=context-secret",
      "--agent",
      pythonAgentId,
    );
    expect(invokeJson<unknown[]>(typescript, home, "context", "show", "--task", taskId)).toEqual([
      expect.objectContaining({
        message_id: pythonContext["message_id"],
        body: "Python token=[REDACTED]",
      }),
    ]);

    const typescriptContext = invokeJson(
      typescript,
      home,
      "context",
      "publish",
      "--task",
      taskId,
      "--summary-file",
      summaryPath,
      "--agent",
      typescriptAgentId,
    );
    expect(invokeJson<unknown[]>(python, home, "context", "show", "--task", taskId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message_id: typescriptContext["message_id"],
          body: "TypeScript password=[REDACTED]",
        }),
        expect.objectContaining({message_id: pythonContext["message_id"]}),
      ]),
    );

    const request = invokeJson(
      typescript,
      home,
      "context",
      "request",
      `@${pythonAgentId}`,
      "--task",
      taskId,
      "--reason",
      "Review token=request-secret",
      "--sender",
      typescriptAgentId,
    );
    expect(invokeJson<unknown[]>(python, home, "inbox", "--agent", pythonAgentId)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          message_id: request["message_id"],
          message_type: "context-request",
          body: "Context request: Review token=[REDACTED]",
        }),
      ]),
    );
    expect(
      JSON.parse(
        readFileSync(
          join(paths.board, "inbox", pythonAgentId, `${String(request["message_id"])}.json`),
          "utf8",
        ),
      ),
    ).toMatchObject({message_type: "context-request", task_id: taskId});
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("round-trips redacted artifact evidence through Python and TypeScript processes", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");
    const pythonSource = join(home, "python-artifact.log");
    const typescriptSource = join(home, "typescript-artifact.log");
    writeFileSync(pythonSource, "python fixture ok\n", "utf8");
    writeFileSync(typescriptSource, "api_key=typescript-artifact-secret\n", "utf8");

    invokeJson(python, home, "user", "set", "--name", "Sergio");
    const task = invokeJson(python, home, "task", "create", "Share artifact evidence");
    const taskId = String(task["task_id"]);
    const pythonArtifact = invokeJson(
      python,
      home,
      "artifact",
      "attach",
      "--task",
      taskId,
      "--type",
      "safe-log",
      "--path",
      pythonSource,
    );
    expect(invokeJson<unknown[]>(typescript, home, "artifact", "list", "--task", taskId)).toEqual([
      expect.objectContaining({
        artifact_id: pythonArtifact["artifact_id"],
        sha256: pythonArtifact["sha256"],
      }),
    ]);

    const typescriptArtifact = invokeJson(
      typescript,
      home,
      "artifact",
      "attach",
      "--task",
      taskId,
      "--type",
      "secret-risk",
      "--path",
      typescriptSource,
      "--visibility",
      "public",
    );
    expect(typescriptArtifact).toMatchObject({redacted: true, visibility: "human-only"});
    expect(readFileSync(String(typescriptArtifact["stored_path"]), "utf8")).toBe(
      "api_key=[REDACTED]\n",
    );
    expect(
      invokeJson(python, home, "artifact", "show", String(typescriptArtifact["artifact_id"])),
    ).toMatchObject({
      task_id: taskId,
      artifact_type: "secret-risk",
      visibility: "human-only",
      sha256: typescriptArtifact["sha256"],
    });
    expect(invokeJson<unknown[]>(python, home, "artifact", "list", "--task", taskId)).toHaveLength(2);

    const database = new Database(paths.localDatabase, {readonly: true});
    expect(database.prepare("SELECT COUNT(*) FROM artifacts WHERE task_id = ?").pluck().get(taskId)).toBe(2);
    database.close();
    const auditTypes = readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes).toContain("artifact.attached");
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("matches Python audit views and Markdown exports byte for byte", () => {
    const home = makeTemporaryDirectory();
    const python = runtime("python");
    const typescript = runtime("typescript");

    invokeJson(python, home, "user", "set", "--name", "Sergio");
    const agent = invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "audit-export",
    );
    const agentId = String(agent["agent_id"]);
    const task = invokeJson(
      python,
      home,
      "task",
      "create",
      "Cross-runtime audit report",
      "--owner",
      agentId,
    );
    const taskId = String(task["task_id"]);
    invokeJson(
      python,
      home,
      "plan",
      "publish",
      "--task",
      taskId,
      "--summary",
      "Verify identical exports",
      "--agent",
      agentId,
    );
    invokeJson(
      typescript,
      home,
      "msg",
      "broadcast",
      "Evidence is ready",
      "--sender",
      agentId,
      "--task",
      taskId,
    );
    invokeJson(
      python,
      home,
      "lease",
      "acquire",
      "env:audit/staging",
      "--mode",
      "exclusive",
      "--agent",
      agentId,
    );

    expect(invokeJson(typescript, home, "audit", "recent", "--limit", "20")).toEqual(
      invokeJson(python, home, "audit", "recent", "--limit", "20"),
    );
    expect(invokeJson(typescript, home, "audit", "task", taskId, "--limit", "20")).toEqual(
      invokeJson(python, home, "audit", "task", taskId, "--limit", "20"),
    );
    expect(
      invokeJson(typescript, home, "audit", "resource", "env:audit/staging", "--limit", "20"),
    ).toEqual(
      invokeJson(python, home, "audit", "resource", "env:audit/staging", "--limit", "20"),
    );
    expect(invokeJson(typescript, home, "audit", "verify")).toEqual(
      invokeJson(python, home, "audit", "verify"),
    );
    expect(invokeJson<string>(typescript, home, "export", "task", taskId)).toBe(
      invokeJson<string>(python, home, "export", "task", taskId),
    );
    expect(
      invokeJson<string>(typescript, home, "export", "resource", "env:audit/staging"),
    ).toBe(invokeJson<string>(python, home, "export", "resource", "env:audit/staging"));
  }, PROCESS_MATRIX_TIMEOUT_MS);
});
