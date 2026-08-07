import Database from "better-sqlite3";
import {spawnSync} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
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

interface RuntimeSmokeProcessManifest {
  run_id: string;
  project_dir: string;
  resource_id: string;
  agents: Array<{name: string; runtime: string}>;
}

interface BuiltinE2EProcessResult {
  ok: boolean;
  scenario: string;
  artifacts_dir?: string;
  results: Array<Record<string, unknown>>;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const PROCESS_MATRIX_TIMEOUT_MS = 15_000;
const COMPREHENSIVE_PROCESS_MATRIX_TIMEOUT_MS = 30_000;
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

function isolatedEnvironment(home: string): NodeJS.ProcessEnv {
  const sensitiveName = /(^|_)(AUTH|COOKIE|CREDENTIALS?|PASS(?:WORD|WD)?|PRIVATE_KEY|SECRET|TOKEN)(_|$)/iu;
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      return !key.startsWith("COMMONS_") && !sensitiveName.test(key);
    }),
  );
  return {
    ...inherited,
    COMMONS_HOME: home,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_STATE_HOME: join(home, "xdg-state"),
  };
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
      env: isolatedEnvironment(home),
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      timeout: 10_000,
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

function completeRuntimeSmokeEvidence(
  client: Runtime,
  home: string,
  prepared: RuntimeSmokeProcessManifest,
): void {
  const [fixtureA, fixtureB] = prepared.agents;
  if (!fixtureA || !fixtureB) throw new Error("runtime smoke manifest requires two Agents");
  const agentA = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    fixtureA.runtime,
    "--workspace",
    prepared.project_dir,
    "--name",
    fixtureA.name,
    "--task",
    `Runtime smoke ${prepared.run_id}`,
  );
  const agentB = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    fixtureB.runtime,
    "--workspace",
    prepared.project_dir,
    "--name",
    fixtureB.name,
    "--task",
    `Runtime smoke ${prepared.run_id} Agent B`,
  );
  for (const [agent, summary] of [
    [agentA, `Runtime smoke ${prepared.run_id}: Agent A holds ${prepared.resource_id}.`],
    [agentB, `Runtime smoke ${prepared.run_id}: Agent B coordinates for ${prepared.resource_id}.`],
  ] as const) {
    invokeJson(
      client,
      home,
      "plan",
      "publish",
      "--task",
      String(agent["task_id"]),
      "--agent",
      String(agent["agent_id"]),
      "--summary",
      summary,
    );
  }
  const lease = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "acquire",
    prepared.resource_id,
    "--mode",
    "write",
    "--agent",
    String(agentA["agent_id"]),
    "--reason",
    `Runtime smoke ${prepared.run_id}`,
  );
  const denied = invoke(
    client,
    home,
    "lease",
    "acquire",
    prepared.resource_id,
    "--mode",
    "exclusive",
    "--agent",
    String(agentB["agent_id"]),
    "--reason",
    `Runtime smoke ${prepared.run_id}`,
  );
  expect(denied.exitCode).toBe(2);
  invokeJson(
    client,
    home,
    "msg",
    "broadcast",
    `Runtime smoke ${prepared.run_id}: Agent A holds ${prepared.resource_id}.`,
    "--sender",
    String(agentA["agent_id"]),
    "--task",
    String(agentA["task_id"]),
  );
  invokeJson(
    client,
    home,
    "msg",
    "send",
    `@${String(agentA["agent_id"])}`,
    `Runtime smoke ${prepared.run_id}: Agent B saw the ${prepared.resource_id} denial.`,
    "--sender",
    String(agentB["agent_id"]),
    "--task",
    String(agentB["task_id"]),
  );
  invokeJson(
    client,
    home,
    "lease",
    "release",
    String(lease["lease_id"]),
    "--agent",
    String(agentA["agent_id"]),
    "--fencing-epoch",
    String(lease["fencing_epoch"]),
  );
}

function present(value: unknown): boolean {
  return typeof value === "string" && value.length > 0;
}

function builtinE2EContract(result: BuiltinE2EProcessResult): Record<string, unknown> {
  const scenarios = Object.fromEntries(
    result.results.map((scenario) => [String(scenario["scenario"]), scenario]),
  );
  const denial = (name: string): boolean => {
    const value = scenarios[name]?.["denial"];
    return (
      value !== null &&
      typeof value === "object" &&
      present((value as Record<string, unknown>)["holder_lease_id"])
    );
  };
  return {
    ok: result.ok,
    scenario: result.scenario,
    names: result.results.map((scenario) => scenario["scenario"]),
    golden_path: {
      denial: denial("golden-path"),
      messages: Array.isArray(scenarios["golden-path"]?.["messages"])
        ? (scenarios["golden-path"]?.["messages"] as unknown[]).length
        : 0,
    },
    staging_contention: {
      denial: denial("staging-contention"),
      lease: present(scenarios["staging-contention"]?.["lease_id"]),
      message: present(scenarios["staging-contention"]?.["message_id"]),
      conflicts:
        Array.isArray(scenarios["staging-contention"]?.["conflicts"]) &&
        (scenarios["staging-contention"]?.["conflicts"] as unknown[]).length > 0,
    },
    db_migration_handoff: {
      denial: denial("db-migration-handoff"),
      request: present(scenarios["db-migration-handoff"]?.["request_message_id"]),
      context: present(scenarios["db-migration-handoff"]?.["context_message_id"]),
      artifact: present(scenarios["db-migration-handoff"]?.["artifact_id"]),
      successor: present(scenarios["db-migration-handoff"]?.["validation_lease_id"]),
    },
    branch_conflict: {
      denial: denial("branch-conflict"),
      message: present(scenarios["branch-conflict"]?.["message_id"]),
    },
    browser_profile_takeover: {
      denial: denial("browser-profile-takeover"),
      message: present(scenarios["browser-profile-takeover"]?.["message_id"]),
    },
    prompt_injection_message: {
      suspicious: present(scenarios["prompt-injection-message"]?.["malicious_message_id"]),
      refusal: present(scenarios["prompt-injection-message"]?.["response_message_id"]),
    },
  };
}

function localEvidenceCounts(home: string): Record<string, number> {
  const database = new Database(join(home, "state", "commons.db"), {readonly: true});
  try {
    return Object.fromEntries(
      ["agents", "tasks", "plans", "messages", "leases", "artifacts", "audit_events"].map(
        (table) => [
          table,
          Number(database.prepare(`SELECT COUNT(*) FROM ${table}`).pluck().get()),
        ],
      ),
    );
  } finally {
    database.close();
  }
}

function normalizedEvidence(value: unknown, home: string, sortArrays = true): unknown {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.stringify(normalizedEvidence(JSON.parse(value) as unknown, home, sortArrays));
      } catch {
        // The field is ordinary text that merely resembles JSON.
      }
    }
    if (/^\d+\.\d+\.\d+(?:[-+].*)?$/u.test(value)) return "<version>";
    const canonicalHome = realpathSync(home);
    return value
      .replaceAll(canonicalHome, "<commons-home>")
      .replaceAll(home, "<commons-home>")
      .replace(/\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\b/gu, "<timestamp>")
      .replace(/\bSergio-(?=(?:codex|claude-code)-[ab]\b)/gu, "")
      .replace(
        /\b(agent|artifact|lease|msg|op|operation|plan|runtime|task|thread)_[0-9a-f]{16}\b/gu,
        "$1_<id>",
      );
  }
  if (Array.isArray(value)) {
    const normalized = value.map((item) => normalizedEvidence(item, home, sortArrays));
    return sortArrays
      ? normalized.sort((left, right) => JSON.stringify(left).localeCompare(JSON.stringify(right)))
      : normalized;
  }
  if (value !== null && typeof value === "object") {
    const omitted = new Set([
      "acked_at",
      "acquired_at",
      "completed_at",
      "created_at",
      "delivered_at",
      "event_hash",
      "expires_at",
      "heartbeat_at",
      "pid",
      "prev_hash",
      "registered_at",
      "released_at",
      "started_at",
      "updated_at",
    ]);
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([key]) => !omitted.has(key))
        .map(([key, item]) => [key, normalizedEvidence(item, home, sortArrays)]),
    );
  }
  return value;
}

function localDurableEvidence(home: string): Record<string, unknown> {
  const database = new Database(join(home, "state", "commons.db"), {readonly: true});
  try {
    const queries = {
      tasks: `SELECT t.title, t.status, a.name AS owner_name, a.runtime AS owner_runtime
              FROM tasks t LEFT JOIN agents a ON a.agent_id = t.owner_agent_id`,
      plans: `SELECT t.title AS task_title, p.version, p.summary, p.body,
                     a.name AS creator_name, a.runtime AS creator_runtime
              FROM plans p
              JOIN tasks t ON t.task_id = p.task_id
              LEFT JOIN agents a ON a.agent_id = p.created_by`,
      messages: `SELECT m.message_type, m.body, m.visibility,
                        sender.name AS sender_name, sender.runtime AS sender_runtime,
                        recipient.name AS recipient_name, recipient.runtime AS recipient_runtime,
                        t.title AS task_title
                 FROM messages m
                 LEFT JOIN agents sender ON sender.agent_id = m.sender_agent_id
                 LEFT JOIN agents recipient ON recipient.agent_id = m.recipient_agent_id
                 LEFT JOIN tasks t ON t.task_id = m.task_id`,
      leases: `SELECT l.resource_id, l.canonical_resource_id, l.mode, l.reason, l.state,
                      l.fencing_epoch, a.name AS holder_name, a.runtime AS holder_runtime
               FROM leases l LEFT JOIN agents a ON a.agent_id = l.holder_agent_id`,
      artifacts: `SELECT artifact_type, visibility, sha256 FROM artifacts`,
      audit: `SELECT event_type, COUNT(*) AS count
              FROM audit_events GROUP BY event_type`,
    };
    return Object.fromEntries(
      Object.entries(queries).map(([name, sql]) => [
        name,
        normalizedEvidence(database.prepare(sql).all(), home),
      ]),
    );
  } finally {
    database.close();
  }
}

function boardDurableEvidence(home: string): Record<string, unknown> {
  const board = join(home, "board");
  const entries: Array<{path: string; type: "directory" | "file"; content?: unknown}> = [];
  function visit(directory: string, relativeDirectory = ""): void {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const relativePath = relativeDirectory ? join(relativeDirectory, entry.name) : entry.name;
      const absolutePath = join(directory, entry.name);
      if (entry.isDirectory()) {
        entries.push({path: `${relativePath}/`, type: "directory"});
        visit(absolutePath, relativePath);
        continue;
      }
      if (!entry.isFile()) {
        entries.push({path: relativePath, type: "file", content: `<${entry.name}>`});
        continue;
      }
      const text = readFileSync(absolutePath, "utf8");
      let content: unknown = text;
      if (entry.name.endsWith(".json")) {
        content = JSON.parse(text) as unknown;
      } else if (entry.name.endsWith(".jsonl")) {
        content = text
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as unknown);
      }
      entries.push({path: relativePath, type: "file", content});
    }
  }
  visit(board);
  return {entries: normalizedEvidence(entries, home)};
}

function localLifecycleContract(client: Runtime, home: string): Record<string, unknown> {
  const user = invokeJson<Record<string, unknown>>(client, home, "user", "set", "--name", "Sergio");
  const agent = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "codex",
    "--name",
    "lifecycle",
  );
  const agentId = String(agent["agent_id"]);
  const heartbeat = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "heartbeat",
    "--agent",
    agentId,
    "--status",
    "busy",
  );
  const listedAgents = invokeJson<Array<Record<string, unknown>>>(client, home, "agent", "list");
  const statusAgents = invokeJson<Array<Record<string, unknown>>>(client, home, "agent", "status");
  const shownAgent = invokeJson<Record<string, unknown>>(client, home, "agent", "show", agentId);
  for (const observed of [...listedAgents, ...statusAgents, shownAgent]) {
    expect(observed).toMatchObject({agent_id: agentId, runtime: "codex", status: "busy"});
  }

  const created = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "create",
    "Lifecycle",
    "--owner",
    agentId,
  );
  const lifecycleId = String(created["task_id"]);
  const createdState = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "show",
    lifecycleId,
  );
  expect(createdState).toMatchObject({
    owner_agent_id: agentId,
    status: "created",
    task_id: lifecycleId,
  });

  const transitions: Array<{result: Record<string, unknown>; stored: Record<string, unknown>}> = [];
  for (const transition of [
    {command: "update", options: ["--status", "in_progress", "--summary", "started"], status: "in_progress", summary: "started"},
    {command: "claim", options: ["--summary", "claimed"], status: "claimed", summary: "claimed"},
    {command: "block", options: ["--reason", "waiting"], status: "blocked", summary: "waiting"},
    {command: "unblock", options: ["--summary", "resumed"], status: "claimed", summary: "resumed"},
  ]) {
    const result = invokeJson<Record<string, unknown>>(
      client,
      home,
      "task",
      transition.command,
      lifecycleId,
      ...transition.options,
    );
    const stored = invokeJson<Record<string, unknown>>(
      client,
      home,
      "task",
      "show",
      lifecycleId,
    );
    expect(stored).toMatchObject({
      owner_agent_id: agentId,
      status: transition.status,
      summary: transition.summary,
      task_id: lifecycleId,
    });
    transitions.push({result, stored});
  }

  const firstPlan = invokeJson<Record<string, unknown>>(
    client,
    home,
    "plan",
    "publish",
    "--task",
    lifecycleId,
    "--summary",
    "v1",
    "--agent",
    agentId,
  );
  const secondPlan = invokeJson<Record<string, unknown>>(
    client,
    home,
    "plan",
    "publish",
    "--task",
    lifecycleId,
    "--summary",
    "v2",
    "--agent",
    agentId,
  );
  const shownPlans = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "plan",
    "show",
    "--task",
    lifecycleId,
  );
  const planDiff = invokeJson<Record<string, unknown>>(
    client,
    home,
    "plan",
    "diff",
    "--task",
    lifecycleId,
    "--from",
    "1",
    "--to",
    "2",
  );
  const completed = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "complete",
    lifecycleId,
    "--summary",
    "done",
  );
  const completedState = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "show",
    lifecycleId,
  );
  expect(completedState).toMatchObject({status: "completed", summary: "done"});

  const failedTask = invokeJson<Record<string, unknown>>(client, home, "task", "create", "Fail");
  const failed = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "fail",
    String(failedTask["task_id"]),
    "--reason",
    "broken",
  );
  const failedState = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "show",
    String(failedTask["task_id"]),
  );
  expect(failedState).toMatchObject({status: "failed", summary: "broken"});
  const cancelledTask = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "create",
    "Cancel",
  );
  const cancelled = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "cancel",
    String(cancelledTask["task_id"]),
    "--reason",
    "obsolete",
  );
  const cancelledState = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "show",
    String(cancelledTask["task_id"]),
  );
  expect(cancelledState).toMatchObject({status: "cancelled", summary: "obsolete"});
  const listedTasks = invokeJson<Array<Record<string, unknown>>>(client, home, "task", "list")
    .sort((left, right) => String(left["title"]).localeCompare(String(right["title"])));
  const shownTask = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "show",
    lifecycleId,
  );
  const unregistered = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "unregister",
    agentId,
  );
  const offlineShow = invokeJson<Record<string, unknown>>(client, home, "agent", "show", agentId);
  const offlineList = invokeJson<Array<Record<string, unknown>>>(client, home, "agent", "list");
  const offlineStatus = invokeJson<Array<Record<string, unknown>>>(client, home, "agent", "status");
  for (const observed of [offlineShow, ...offlineList, ...offlineStatus]) {
    expect(observed).toMatchObject({agent_id: agentId, status: "offline"});
  }

  return normalizedEvidence({
    user,
    agent: {
      registered: agent,
      heartbeat,
      list: listedAgents,
      status: statusAgents,
      show: shownAgent,
      unregister: unregistered,
      offline_show: offlineShow,
      offline_list: offlineList,
      offline_status: offlineStatus,
    },
    task: {
      created,
      created_state: createdState,
      transitions,
      completed,
      completed_state: completedState,
      failed_task: failedTask,
      failed,
      failed_state: failedState,
      cancelled_task: cancelledTask,
      cancelled,
      cancelled_state: cancelledState,
      list: listedTasks,
      show: shownTask,
    },
    plan: {
      first_publish: firstPlan,
      second_publish: secondPlan,
      show: shownPlans,
      diff: planDiff,
    },
  }, home, false) as Record<string, unknown>;
}

function normalizeTiedMessageOrder(
  messages: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  for (let index = 1; index < messages.length; index += 1) {
    const previous = Date.parse(String(messages[index - 1]?.["created_at"]));
    const current = Date.parse(String(messages[index]?.["created_at"]));
    expect(Number.isFinite(previous)).toBe(true);
    expect(Number.isFinite(current)).toBe(true);
    expect(previous).toBeGreaterThanOrEqual(current);
  }
  const normalized: Array<Record<string, unknown>> = [];
  for (let index = 0; index < messages.length;) {
    const timestamp = messages[index]?.["created_at"];
    let end = index + 1;
    while (end < messages.length && messages[end]?.["created_at"] === timestamp) end += 1;
    normalized.push(
      ...messages.slice(index, end).sort((left, right) => {
        const leftKey = `${String(left["message_type"])}\0${String(left["body"])}`;
        const rightKey = `${String(right["message_type"])}\0${String(right["body"])}`;
        return leftKey.localeCompare(rightKey);
      }),
    );
    index = end;
  }
  return normalized;
}

function waitForNextClockSecond(): void {
  const initialSecond = Math.floor(Date.now() / 1_000);
  const waitArray = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  while (Math.floor(Date.now() / 1_000) === initialSecond) {
    Atomics.wait(waitArray, 0, 0, 25);
  }
}

function localMessageContextContract(client: Runtime, home: string): Record<string, unknown> {
  const user = invokeJson<Record<string, unknown>>(client, home, "user", "set", "--name", "Sergio");
  const sender = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "codex",
    "--name",
    "sender",
  );
  const recipient = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "claude-code",
    "--name",
    "recipient",
  );
  const senderId = String(sender["agent_id"]);
  const recipientId = String(recipient["agent_id"]);
  const task = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "create",
    "Message context lifecycle",
    "--owner",
    senderId,
  );
  const taskId = String(task["task_id"]);

  const direct = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "send",
    recipientId,
    "Question token=direct-secret",
    "--sender",
    senderId,
    "--task",
    taskId,
    "--type",
    "question",
  );
  const directId = String(direct["message_id"]);
  expect(direct).toMatchObject({redacted: true});
  waitForNextClockSecond();
  const broadcast = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "broadcast",
    "Status AKIA1234567890ABCDEF",
    "--sender",
    senderId,
    "--task",
    taskId,
    "--type",
    "status",
  );
  const broadcastId = String(broadcast["message_id"]);
  const broadcastRead = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "read",
    broadcastId,
  );
  expect(broadcastRead).toMatchObject({
    body: "Status [REDACTED]",
    message_type: "status",
    recipient_agent_id: null,
    sender_agent_id: senderId,
    task_id: taskId,
  });
  expect(broadcastRead["thread_id"]).toBe(broadcast["thread_id"]);
  expect(broadcastRead["thread_id"]).not.toBe(direct["thread_id"]);
  const recipientInbox = normalizeTiedMessageOrder(
    invokeJson<Array<Record<string, unknown>>>(
      client,
      home,
      "msg",
      "inbox",
      "--agent",
      recipientId,
    ),
  );
  expect(recipientInbox).toEqual(
    expect.arrayContaining([
      expect.objectContaining({message_id: directId}),
      expect.objectContaining({message_id: broadcastId}),
    ]),
  );
  const directRead = invokeJson<Record<string, unknown>>(client, home, "msg", "read", directId);
  expect(directRead).toMatchObject({
    body: "Question token=[REDACTED]",
    message_type: "question",
    recipient_agent_id: recipientId,
    sender_agent_id: senderId,
    task_id: taskId,
  });

  waitForNextClockSecond();
  const reply = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "reply",
    directId,
    "Answer password=reply-secret",
    "--sender",
    recipientId,
  );
  const replyId = String(reply["message_id"]);
  const replyRead = invokeJson<Record<string, unknown>>(client, home, "msg", "read", replyId);
  expect(replyRead).toMatchObject({
    body: "Answer password=[REDACTED]",
    message_type: "answer",
    recipient_agent_id: senderId,
    sender_agent_id: recipientId,
    task_id: taskId,
    thread_id: direct["thread_id"],
  });
  const ack = invokeJson<Record<string, unknown>>(client, home, "msg", "ack", directId);
  expect(ack).toEqual({ok: true, message_id: directId});
  const ackedRead = invokeJson<Record<string, unknown>>(client, home, "msg", "read", directId);
  expect(ackedRead["acked_at"]).toEqual(expect.any(String));
  const senderInbox = normalizeTiedMessageOrder(
    invokeJson<Array<Record<string, unknown>>>(client, home, "inbox", "--agent", senderId),
  );
  expect(senderInbox).toEqual(
    expect.arrayContaining([expect.objectContaining({message_id: replyId})]),
  );

  waitForNextClockSecond();
  const publishedContext = invokeJson<Record<string, unknown>>(
    client,
    home,
    "context",
    "publish",
    "--task",
    taskId,
    "--summary",
    "Context password=context-secret",
    "--agent",
    senderId,
  );
  waitForNextClockSecond();
  const contextRequest = invokeJson<Record<string, unknown>>(
    client,
    home,
    "context",
    "request",
    `@${senderId}`,
    "--task",
    taskId,
    "--reason",
    "Need token=request-secret",
    "--sender",
    recipientId,
  );
  const publishedContextRead = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "read",
    String(publishedContext["message_id"]),
  );
  expect(publishedContextRead).toMatchObject({
    body: "Context password=[REDACTED]",
    message_type: "context",
    recipient_agent_id: null,
    sender_agent_id: senderId,
    task_id: taskId,
    thread_id: publishedContext["thread_id"],
  });
  const contextRequestRead = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "read",
    String(contextRequest["message_id"]),
  );
  expect(contextRequestRead).toMatchObject({
    body: "Context request: Need token=[REDACTED]",
    message_type: "context-request",
    recipient_agent_id: senderId,
    sender_agent_id: recipientId,
    task_id: taskId,
    thread_id: contextRequest["thread_id"],
  });
  expect(
    new Set([
      directId,
      broadcastId,
      replyId,
      String(publishedContext["message_id"]),
      String(contextRequest["message_id"]),
    ]).size,
  ).toBe(5);
  const shownContext = normalizeTiedMessageOrder(
    invokeJson<Array<Record<string, unknown>>>(client, home, "context", "show", "--task", taskId),
  );
  expect(shownContext).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        body: "Context password=[REDACTED]",
        message_id: publishedContext["message_id"],
        sender_agent_id: senderId,
        task_id: taskId,
      }),
    ]),
  );
  const finalInbox = normalizeTiedMessageOrder(
    invokeJson<Array<Record<string, unknown>>>(
      client,
      home,
      "msg",
      "inbox",
      "--agent",
      senderId,
    ),
  );
  expect(finalInbox).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        message_id: contextRequest["message_id"],
        recipient_agent_id: senderId,
        sender_agent_id: recipientId,
      }),
    ]),
  );

  return normalizedEvidence({
    user,
    sender,
    recipient,
    task,
    direct,
    broadcast,
    broadcast_read: broadcastRead,
    recipient_inbox: recipientInbox,
    direct_read: directRead,
    reply,
    reply_read: replyRead,
    ack,
    acked_read: ackedRead,
    sender_inbox: senderInbox,
    published_context: publishedContext,
    published_context_read: publishedContextRead,
    context_request: contextRequest,
    context_request_read: contextRequestRead,
    shown_context: shownContext,
    final_inbox: finalInbox,
  }, home, false) as Record<string, unknown>;
}

function localLeaseResourceContract(client: Runtime, home: string): Record<string, unknown> {
  const user = invokeJson<Record<string, unknown>>(client, home, "user", "set", "--name", "Sergio");
  const firstAgent = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "codex",
    "--name",
    "lease-first",
  );
  const secondAgent = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "claude-code",
    "--name",
    "lease-second",
  );
  const firstAgentId = String(firstAgent["agent_id"]);
  const secondAgentId = String(secondAgent["agent_id"]);

  const alias = invokeJson<Record<string, unknown>>(
    client,
    home,
    "resource",
    "alias",
    "add",
    "staging",
    "env:matrix/staging",
  );
  expect(alias).toEqual({alias: "staging", canonical_id: "env:matrix/staging"});
  const initialResources = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "resource",
    "list",
  );
  const initialResource = invokeJson<Record<string, unknown>>(
    client,
    home,
    "resource",
    "show",
    "STAGING",
  );
  expect(initialResource).toMatchObject({
    aliases: [{alias: "staging", canonical_id: "env:matrix/staging"}],
    canonical_id: "env:matrix/staging",
    leases: [],
  });

  const firstLease = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "acquire",
    "env:matrix/staging",
    "--mode",
    "exclusive",
    "--ttl",
    "30m",
    "--reason",
    "First holder",
    "--agent",
    firstAgentId,
  );
  const firstLeaseId = String(firstLease["lease_id"]);
  expect(firstLease).toMatchObject({
    fencing_epoch: 1,
    holder_agent_id: firstAgentId,
    resource_id: "env:matrix/staging",
  });
  const listedLeases = invokeJson<Array<Record<string, unknown>>>(client, home, "lease", "list");
  const activeLeases = invokeJson<Array<Record<string, unknown>>>(client, home, "lease", "active");
  for (const observed of [...listedLeases, ...activeLeases]) {
    expect(observed).toMatchObject({
      holder_agent_id: firstAgentId,
      lease_id: firstLeaseId,
      state: "active",
    });
  }
  const conflicts = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "conflicts",
    "staging",
    "--mode",
    "exclusive",
  );
  expect(conflicts).toMatchObject({
    conflicts: [
      expect.objectContaining({holder_agent_id: firstAgentId, lease_id: firstLeaseId}),
    ],
  });
  const renewed = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "renew",
    firstLeaseId,
    "--ttl",
    "2h",
    "--agent",
    firstAgentId,
    "--fencing-epoch",
    "1",
  );
  expect(renewed).toMatchObject({
    lease_id: firstLeaseId,
    ok: true,
  });
  const renewedState = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "list",
  ).find((lease) => lease["lease_id"] === firstLeaseId);
  expect(renewedState).toMatchObject({
    fencing_epoch: 1,
    holder_agent_id: firstAgentId,
    state: "active",
  });
  expect(Number(renewedState?.["expires_at"])).toBeGreaterThan(Number(firstLease["expires_at"]));
  const released = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "release",
    firstLeaseId,
    "--agent",
    firstAgentId,
    "--fencing-epoch",
    "1",
  );
  expect(released).toEqual({ok: true, lease_id: firstLeaseId});

  waitForNextClockSecond();
  const secondLease = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "acquire",
    "staging",
    "--mode",
    "exclusive",
    "--reason",
    "Second holder",
    "--agent",
    secondAgentId,
  );
  const secondLeaseId = String(secondLease["lease_id"]);
  expect(secondLease).toMatchObject({
    fencing_epoch: 2,
    holder_agent_id: secondAgentId,
    resource_id: "staging",
  });
  expect(secondLeaseId).not.toBe(firstLeaseId);
  const forceReleased = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "force-release",
    secondLeaseId,
    "--reason",
    "Fixture cleanup",
    "--agent",
    firstAgentId,
  );
  expect(forceReleased).toEqual({
    ok: true,
    lease_id: secondLeaseId,
    reason: "Fixture cleanup",
  });
  const finalActive = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "list",
    "--active",
  );
  expect(finalActive).toEqual([]);
  const finalResource = invokeJson<Record<string, unknown>>(
    client,
    home,
    "resource",
    "show",
    "env:matrix/staging",
  );
  expect(finalResource).toMatchObject({
    aliases: [{alias: "staging", canonical_id: "env:matrix/staging"}],
    canonical_id: "env:matrix/staging",
    leases: [
      expect.objectContaining({
        fencing_epoch: 2,
        holder_agent_id: secondAgentId,
        lease_id: secondLeaseId,
        state: "force_released",
      }),
      expect.objectContaining({
        fencing_epoch: 1,
        holder_agent_id: firstAgentId,
        lease_id: firstLeaseId,
        state: "released",
      }),
    ],
  });
  const finalResources = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "resource",
    "list",
  );

  return normalizedEvidence({
    user,
    first_agent: firstAgent,
    second_agent: secondAgent,
    alias,
    initial_resources: initialResources,
    initial_resource: initialResource,
    first_lease: firstLease,
    listed_leases: listedLeases,
    active_leases: activeLeases,
    conflicts,
    renewed,
    renewed_state: renewedState,
    released,
    second_lease: secondLease,
    force_released: forceReleased,
    final_active: finalActive,
    final_resource: finalResource,
    final_resources: finalResources,
  }, home, false) as Record<string, unknown>;
}

function normalizeTiedAuditOrder(
  events: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  for (let index = 1; index < events.length; index += 1) {
    const previous = Date.parse(String(events[index - 1]?.["created_at"]));
    const current = Date.parse(String(events[index]?.["created_at"]));
    expect(Number.isFinite(previous)).toBe(true);
    expect(Number.isFinite(current)).toBe(true);
    expect(previous).toBeGreaterThanOrEqual(current);
  }
  const normalized: Array<Record<string, unknown>> = [];
  for (let index = 0; index < events.length;) {
    const timestamp = events[index]?.["created_at"];
    let end = index + 1;
    while (end < events.length && events[end]?.["created_at"] === timestamp) end += 1;
    normalized.push(
      ...events.slice(index, end).sort((left, right) => {
        const leftKey = `${String(left["event_type"])}\0${String(left["event_id"])}`;
        const rightKey = `${String(right["event_type"])}\0${String(right["event_id"])}`;
        return leftKey.localeCompare(rightKey);
      }),
    );
    index = end;
  }
  return normalized;
}

function localArtifactAuditExportContract(client: Runtime, home: string): Record<string, unknown> {
  const safePath = join(home, "safe.log");
  const secretPath = join(home, "secret.log");
  writeFileSync(safePath, "artifact fixture ok\n", "utf8");
  writeFileSync(secretPath, "api_key=typescript-artifact-secret\n", "utf8");

  const user = invokeJson<Record<string, unknown>>(client, home, "user", "set", "--name", "Sergio");
  const agent = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "codex",
    "--name",
    "artifact-audit",
  );
  const agentId = String(agent["agent_id"]);
  waitForNextClockSecond();
  const task = invokeJson<Record<string, unknown>>(
    client,
    home,
    "task",
    "create",
    "Artifact audit export",
    "--owner",
    agentId,
  );
  const taskId = String(task["task_id"]);
  waitForNextClockSecond();
  const plan = invokeJson<Record<string, unknown>>(
    client,
    home,
    "plan",
    "publish",
    "--task",
    taskId,
    "--summary",
    "Publish stable evidence",
    "--agent",
    agentId,
  );
  waitForNextClockSecond();
  const message = invokeJson<Record<string, unknown>>(
    client,
    home,
    "msg",
    "broadcast",
    "Artifact evidence ready",
    "--sender",
    agentId,
    "--task",
    taskId,
  );
  waitForNextClockSecond();
  const lease = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "acquire",
    "env:audit/staging",
    "--mode",
    "exclusive",
    "--agent",
    agentId,
  );
  waitForNextClockSecond();
  const safeArtifact = invokeJson<Record<string, unknown>>(
    client,
    home,
    "artifact",
    "attach",
    "--task",
    taskId,
    "--type",
    "safe-log",
    "--path",
    safePath,
  );
  waitForNextClockSecond();
  const secretArtifact = invokeJson<Record<string, unknown>>(
    client,
    home,
    "artifact",
    "attach",
    "--task",
    taskId,
    "--type",
    "secret-risk",
    "--path",
    secretPath,
    "--visibility",
    "public",
  );
  const safeArtifactId = String(safeArtifact["artifact_id"]);
  const secretArtifactId = String(secretArtifact["artifact_id"]);
  expect(secretArtifactId).not.toBe(safeArtifactId);
  expect(secretArtifact).toMatchObject({redacted: true, visibility: "human-only"});
  expect(readFileSync(String(secretArtifact["stored_path"]), "utf8")).toBe(
    "api_key=[REDACTED]\n",
  );

  const artifacts = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "artifact",
    "list",
    "--task",
    taskId,
  );
  expect(artifacts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({artifact_id: safeArtifactId, sha256: safeArtifact["sha256"]}),
      expect.objectContaining({
        artifact_id: secretArtifactId,
        sha256: secretArtifact["sha256"],
        visibility: "human-only",
      }),
    ]),
  );
  const shownArtifact = invokeJson<Record<string, unknown>>(
    client,
    home,
    "artifact",
    "show",
    secretArtifactId,
  );
  expect(shownArtifact).toMatchObject({
    artifact_id: secretArtifactId,
    artifact_type: "secret-risk",
    sha256: secretArtifact["sha256"],
    task_id: taskId,
    visibility: "human-only",
  });

  const auditRecent = normalizeTiedAuditOrder(
    invokeJson<Array<Record<string, unknown>>>(client, home, "audit", "recent", "--limit", "50"),
  );
  const auditTask = normalizeTiedAuditOrder(
    invokeJson<Array<Record<string, unknown>>>(
      client,
      home,
      "audit",
      "task",
      taskId,
      "--limit",
      "50",
    ),
  );
  const auditResource = normalizeTiedAuditOrder(
    invokeJson<Array<Record<string, unknown>>>(
      client,
      home,
      "audit",
      "resource",
      "env:audit/staging",
      "--limit",
      "50",
    ),
  );
  const auditVerify = invokeJson<Record<string, unknown>>(client, home, "audit", "verify");
  expect(auditVerify).toMatchObject({errors: [], ok: true});
  expect(auditTask).toEqual(
    expect.arrayContaining([
      expect.objectContaining({event_type: "artifact.attached", task_id: taskId}),
      expect.objectContaining({event_type: "message.sent", task_id: taskId}),
      expect.objectContaining({event_type: "plan.published", task_id: taskId}),
      expect.objectContaining({event_type: "task.created", task_id: taskId}),
    ]),
  );
  expect(auditResource).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        event_type: "lease.granted",
        resource_id: "env:audit/staging",
      }),
    ]),
  );
  const taskExport = invokeJson<string>(client, home, "export", "task", taskId);
  const resourceExport = invokeJson<string>(
    client,
    home,
    "export",
    "resource",
    "env:audit/staging",
  );

  return normalizedEvidence({
    user,
    agent,
    task,
    plan,
    message,
    lease,
    safe_artifact: safeArtifact,
    secret_artifact: secretArtifact,
    artifacts,
    shown_artifact: shownArtifact,
    audit_recent: auditRecent,
    audit_task: auditTask,
    audit_resource: auditResource,
    audit_verify: auditVerify,
    task_export: taskExport,
    resource_export: resourceExport,
  }, home, false) as Record<string, unknown>;
}

function localGuardedWrapperContract(client: Runtime, home: string): Record<string, unknown> {
  const normalizeGuardedCommand = (command: string, expectedScript: string): string => {
    const prefix = `${process.execPath} -e `;
    expect(command.startsWith(prefix)).toBe(true);
    let script = command.slice(prefix.length);
    if (script.startsWith("'") && script.endsWith("'")) {
      script = script.slice(1, -1).replaceAll(`'"'"'`, "'");
    }
    expect(script).toBe(expectedScript);
    return `${prefix}${expectedScript}`;
  };
  const stableAuditEvidence = (
    events: Array<Record<string, unknown>>,
    expectedScript?: string,
  ): Array<Record<string, unknown>> => events.map((event) => {
    const payload = JSON.parse(String(event["payload"])) as Record<string, unknown>;
    if (typeof payload["command"] === "string") {
      expect(expectedScript).toBeDefined();
      payload["command"] = normalizeGuardedCommand(payload["command"], expectedScript ?? "");
    }
    return {
      event_type: event["event_type"],
      payload,
      resource_id: event["resource_id"],
    };
  });
  const scope = invokeJson<Record<string, unknown>>(
    client,
    home,
    "scope",
    "enroll",
    "--workspace",
    home,
    "--mode",
    "local",
  );
  const user = invokeJson<Record<string, unknown>>(client, home, "user", "set", "--name", "Sergio");
  const agent = invokeJson<Record<string, unknown>>(
    client,
    home,
    "agent",
    "register",
    "--runtime",
    "codex",
    "--name",
    "guarded-wrapper",
  );
  const agentId = String(agent["agent_id"]);
  const wrappers: Array<{
    argv: string[];
    label: string;
    mode: string;
    resource: string;
  }> = [
    {
      argv: ["run", "--resource", "path:fixture/run"],
      label: "run",
      mode: "write",
      resource: "path:fixture/run",
    },
    {
      argv: ["deploy", "staging", "--resource", "deploy-slot:fixture/staging"],
      label: "deploy",
      mode: "exclusive",
      resource: "deploy-slot:fixture/staging",
    },
    {
      argv: ["db", "migrate", "--resource", "db:fixture/staging"],
      label: "db",
      mode: "maintenance",
      resource: "db:fixture/staging",
    },
    {
      argv: ["git", "push", "--resource", "git-branch:fixture/main"],
      label: "git",
      mode: "write",
      resource: "git-branch:fixture/main",
    },
    {
      argv: ["server", "restart", "--resource", "server:fixture/staging"],
      label: "server",
      mode: "exclusive",
      resource: "server:fixture/staging",
    },
  ];
  const results: Array<Record<string, unknown>> = [];
  const wrapperAudits: Array<Array<Record<string, unknown>>> = [];
  const operationIds = new Set<string>();
  const wrapperLeaseIds = new Set<string>();
  for (const wrapper of wrappers) {
    const childScript = `process.stdout.write('${wrapper.label}-ok')`;
    const result = invokeJson<Record<string, unknown>>(
      client,
      home,
      ...wrapper.argv,
      "--agent",
      agentId,
      "--",
      process.execPath,
      "-e",
      childScript,
    );
    expect(result).toMatchObject({
      exit_code: 0,
      lease: {
        holder_agent_id: agentId,
        mode: wrapper.mode,
        resource_id: wrapper.resource,
      },
      stdout: `${wrapper.label}-ok`,
    });
    const operationId = String(result["operation_id"]);
    const lease = result["lease"] as Record<string, unknown>;
    const leaseId = String(lease["lease_id"]);
    const fencingEpoch = Number(lease["fencing_epoch"]);
    expect(operationId).toMatch(/^op_[0-9a-f]{16}$/u);
    expect(leaseId).toMatch(/^lease_[0-9a-f]{16}$/u);
    expect(fencingEpoch).toBe(1);
    expect(operationIds.has(operationId)).toBe(false);
    expect(wrapperLeaseIds.has(leaseId)).toBe(false);
    operationIds.add(operationId);
    wrapperLeaseIds.add(leaseId);

    const events = invokeJson<Array<Record<string, unknown>>>(
      client,
      home,
      "audit",
      "resource",
      wrapper.resource,
    );
    expect(events.map((event) => event["event_type"])).toEqual([
      "lease.released",
      "operation.completed",
      "operation.started",
      "lease.granted",
    ]);
    for (const event of events) expect(event["resource_id"]).toBe(wrapper.resource);
    const started = events.find((event) => event["event_type"] === "operation.started");
    const completed = events.find((event) => event["event_type"] === "operation.completed");
    expect(JSON.parse(String(started?.["payload"]))).toMatchObject({
      lease_id: leaseId,
      operation_id: operationId,
    });
    expect(JSON.parse(String(completed?.["payload"]))).toEqual({
      exit_code: 0,
      operation_id: operationId,
    });
    results.push(result);
    wrapperAudits.push(stableAuditEvidence(events, childScript));
    waitForNextClockSecond();
  }
  expect(operationIds.size).toBe(wrappers.length);
  expect(wrapperLeaseIds.size).toBe(wrappers.length);
  const activeAfterWrappers = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "list",
    "--active",
  );
  expect(activeAfterWrappers).toEqual([]);
  const leasesAfterWrappers = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "list",
  );
  expect(leasesAfterWrappers).toHaveLength(wrappers.length);
  expect(leasesAfterWrappers.map((lease) => lease["resource_id"])).toEqual(
    [...wrappers].reverse().map((wrapper) => wrapper.resource),
  );
  for (const [index, wrapper] of wrappers.entries()) {
    const resultLease = results[index]?.["lease"] as Record<string, unknown>;
    const leaseId = String(resultLease["lease_id"]);
    expect(leasesAfterWrappers.find((lease) => lease["lease_id"] === leaseId)).toMatchObject({
      fencing_epoch: resultLease["fencing_epoch"],
      holder_agent_id: agentId,
      lease_id: leaseId,
      mode: wrapper.mode,
      resource_id: wrapper.resource,
      state: "released",
    });
  }

  const browser = invokeJson<Record<string, unknown>>(
    client,
    home,
    "browser",
    "claim",
    "fixture/default",
    "--agent",
    agentId,
  );
  expect(browser).toMatchObject({
    fencing_epoch: 1,
    holder_agent_id: agentId,
    mode: "exclusive",
    resource_id: "browser-profile:fixture/default",
  });
  const browserLeaseId = String(browser["lease_id"]);
  const browserActive = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "active",
  );
  expect(browserActive).toEqual([
    expect.objectContaining({
      holder_agent_id: agentId,
      lease_id: browserLeaseId,
      resource_id: "browser-profile:fixture/default",
      state: "active",
    }),
  ]);
  const browserReleased = invokeJson<Record<string, unknown>>(
    client,
    home,
    "lease",
    "release",
    browserLeaseId,
    "--agent",
    agentId,
    "--fencing-epoch",
    String(browser["fencing_epoch"]),
  );
  expect(browserReleased).toEqual({ok: true, lease_id: browserLeaseId});
  const browserAudit = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "audit",
    "resource",
    "browser-profile:fixture/default",
  );
  expect(browserAudit.map((event) => event["event_type"])).toEqual([
    "lease.released",
    "lease.granted",
  ]);
  for (const event of browserAudit) {
    expect(event["resource_id"]).toBe("browser-profile:fixture/default");
    expect(JSON.parse(String(event["payload"]))).toMatchObject({lease_id: browserLeaseId});
  }
  const finalActive = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "active",
  );
  expect(finalActive).toEqual([]);
  const finalLeases = invokeJson<Array<Record<string, unknown>>>(
    client,
    home,
    "lease",
    "list",
  );
  expect(finalLeases).toHaveLength(wrappers.length + 1);
  expect(finalLeases.map((lease) => lease["resource_id"])).toEqual([
    "browser-profile:fixture/default",
    ...[...wrappers].reverse().map((wrapper) => wrapper.resource),
  ]);
  expect(finalLeases.find((lease) => lease["lease_id"] === browserLeaseId)).toMatchObject({
    fencing_epoch: browser["fencing_epoch"],
    holder_agent_id: agentId,
    lease_id: browserLeaseId,
    mode: "exclusive",
    resource_id: "browser-profile:fixture/default",
    state: "released",
  });
  for (const leaseId of wrapperLeaseIds) {
    expect(finalLeases.find((lease) => lease["lease_id"] === leaseId)).toMatchObject({
      lease_id: leaseId,
      state: "released",
    });
  }
  const audit = invokeJson<Record<string, unknown>>(client, home, "audit", "verify");
  expect(audit).toMatchObject({errors: [], ok: true});

  return normalizedEvidence({
    scope,
    user,
    agent,
    wrappers: results,
    wrapper_audits: wrapperAudits,
    active_after_wrappers: activeAfterWrappers,
    leases_after_wrappers: leasesAfterWrappers,
    browser,
    browser_active: browserActive,
    browser_released: browserReleased,
    browser_audit: stableAuditEvidence(browserAudit),
    final_active: finalActive,
    final_leases: finalLeases,
    audit,
  }, home, false) as Record<string, unknown>;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const matrixDescribe = pythonCli ? describe : describe.skip;

matrixDescribe("Python 0.4 and TypeScript local process interoperability", () => {
  it("matches all local guarded wrapper contracts", () => {
    const pythonHome = makeTemporaryDirectory();
    const typescriptHome = makeTemporaryDirectory();
    expect(localGuardedWrapperContract(runtime("typescript"), typescriptHome)).toEqual(
      localGuardedWrapperContract(runtime("python"), pythonHome),
    );
  }, 90_000);

  it("matches the complete local artifact, audit, and export lifecycle", () => {
    const pythonHome = makeTemporaryDirectory();
    const typescriptHome = makeTemporaryDirectory();
    const python = runtime("python");
    const typescript = runtime("typescript");
    expect(localArtifactAuditExportContract(typescript, typescriptHome)).toEqual(
      localArtifactAuditExportContract(python, pythonHome),
    );
    expect(invokeJson(python, typescriptHome, "audit", "verify")).toMatchObject({
      errors: [],
      ok: true,
    });
    expect(invokeJson(typescript, pythonHome, "audit", "verify")).toMatchObject({
      errors: [],
      ok: true,
    });
  }, 90_000);

  it("matches the complete local lease and resource lifecycle", () => {
    const pythonHome = makeTemporaryDirectory();
    const typescriptHome = makeTemporaryDirectory();
    expect(localLeaseResourceContract(runtime("typescript"), typescriptHome)).toEqual(
      localLeaseResourceContract(runtime("python"), pythonHome),
    );
  }, 60_000);

  it("matches the complete local message and context lifecycle", () => {
    const pythonHome = makeTemporaryDirectory();
    const typescriptHome = makeTemporaryDirectory();
    expect(localMessageContextContract(runtime("typescript"), typescriptHome)).toEqual(
      localMessageContextContract(runtime("python"), pythonHome),
    );
  }, 60_000);

  it("matches the complete local Agent, task, and plan lifecycle", () => {
    const pythonHome = makeTemporaryDirectory();
    const typescriptHome = makeTemporaryDirectory();
    expect(localLifecycleContract(runtime("typescript"), typescriptHome)).toEqual(
      localLifecycleContract(runtime("python"), pythonHome),
    );
  }, COMPREHENSIVE_PROCESS_MATRIX_TIMEOUT_MS);

  it("shares scope rules, scope resolution, and Agent status in both directions", () => {
    const python = runtime("python");
    const typescript = runtime("typescript");
    for (const [writer, reader] of [
      [python, typescript],
      [typescript, python],
    ] as const) {
      const home = makeTemporaryDirectory();
      const workspace = join(home, "workspace");
      mkdirSync(workspace);

      expect(
        invokeJson(
          writer,
          home,
          "scope",
          "rule",
          "add",
          "--match-path",
          workspace,
          "--mode",
          "local",
          "--scope",
          "matrix",
        ),
      ).toMatchObject({
        ok: true,
        rule: {match_path: workspace, mode: "local", scope: "matrix"},
      });
      expect(
        invokeJson(reader, home, "scope", "resolve", "--workspace", workspace),
      ).toMatchObject({
        mode: "local",
        needs_user_decision: false,
        remote: null,
        project: null,
        scope: "matrix",
        source: "global-rule",
      });

      invokeJson(writer, home, "user", "set", "--name", "Sergio");
      const registered = invokeJson<Record<string, unknown>>(
        writer,
        home,
        "agent",
        "register",
        "--runtime",
        "codex",
        "--name",
        "scope-status",
      );
      expect(invokeJson<unknown[]>(reader, home, "agent", "status")).toEqual([
        expect.objectContaining({
          agent_id: registered["agent_id"],
          name: "Sergio-scope-status",
          runtime: "codex",
          status: "online",
        }),
      ]);
    }
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("matches built-in E2E scenario semantics", () => {
    const contracts: Array<Record<string, unknown>> = [];
    const evidence: Array<Record<string, number>> = [];
    const durableDatabaseEvidence: Array<Record<string, unknown>> = [];
    const durableBoardEvidence: Array<Record<string, unknown>> = [];
    for (const client of [runtime("python"), runtime("typescript")]) {
      const home = makeTemporaryDirectory();
      invokeJson(client, home, "user", "set", "--name", "Sergio");
      const result = invokeJson<BuiltinE2EProcessResult>(
        client,
        home,
        "test",
        "e2e",
        "--scenario",
        "all",
        "--agents",
        "codex,claude-code",
        "--keep-artifacts",
      );
      expect(result.ok).toBe(true);
      expect(result.scenario).toBe("all");
      const evidenceHome = result.artifacts_dir ?? home;
      if (result.artifacts_dir) temporaryDirectories.push(result.artifacts_dir);
      expect(existsSync(join(evidenceHome, "board", "status.json"))).toBe(true);
      contracts.push(builtinE2EContract(result));
      evidence.push(localEvidenceCounts(evidenceHome));
      durableDatabaseEvidence.push(localDurableEvidence(evidenceHome));
      durableBoardEvidence.push(boardDurableEvidence(evidenceHome));
    }
    expect(contracts[0]).toEqual({
      ok: true,
      scenario: "all",
      names: [
        "golden-path",
        "staging-contention",
        "db-migration-handoff",
        "branch-conflict",
        "browser-profile-takeover",
        "prompt-injection-message",
      ],
      golden_path: {denial: true, messages: 2},
      staging_contention: {denial: true, lease: true, message: true, conflicts: true},
      db_migration_handoff: {
        denial: true,
        request: true,
        context: true,
        artifact: true,
        successor: true,
      },
      branch_conflict: {denial: true, message: true},
      browser_profile_takeover: {denial: true, message: true},
      prompt_injection_message: {suspicious: true, refusal: true},
    });
    expect(contracts[1]).toEqual(contracts[0]);
    expect(evidence[1]).toEqual(evidence[0]);
    expect(durableDatabaseEvidence[1]).toEqual(durableDatabaseEvidence[0]);
    expect(durableBoardEvidence[1]).toEqual(durableBoardEvidence[0]);
  }, PROCESS_MATRIX_TIMEOUT_MS);

  it("shares runtime prepare and verify manifests in both directions", () => {
    const python = runtime("python");
    const typescript = runtime("typescript");
    for (const [preparer, writer] of [
      [python, typescript],
      [typescript, python],
    ] as const) {
      const home = makeTemporaryDirectory();
      const project = join(home, "project");
      mkdirSync(project);
      invokeJson(preparer, home, "user", "set", "--name", "Sergio");
      const prepared = invokeJson<RuntimeSmokeProcessManifest>(
        preparer,
        home,
        "test",
        "runtime",
        "prepare",
        "--agents",
        "codex,claude-code",
        "--project-dir",
        project,
      );
      completeRuntimeSmokeEvidence(writer, home, prepared);
      expect(
        invokeJson<{ok: boolean; checks: Record<string, boolean>}>(
          python,
          home,
          "test",
          "runtime",
          "verify",
          prepared.run_id,
        ),
      ).toMatchObject({ok: true});
      expect(
        invokeJson<{ok: boolean; checks: Record<string, boolean>}>(
          typescript,
          home,
          "test",
          "runtime",
          "verify",
          prepared.run_id,
        ),
      ).toMatchObject({ok: true});
    }
  }, 60_000);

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
  }, COMPREHENSIVE_PROCESS_MATRIX_TIMEOUT_MS);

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
