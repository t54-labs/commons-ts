import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import Database from "better-sqlite3";
import {inspectProcess} from "../process/process-identity.js";

type RuntimeName = "codex" | "claude-code" | "cline";
type JsonObject = Record<string, unknown>;

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

interface RuntimeHarness {
  runtime: RuntimeName;
  home: string;
  userHome: string;
  workspace: string;
  daemonPort: number;
  environment: NodeJS.ProcessEnv;
  sessionId: string;
  nativeAgentId: string;
  agentId: string;
  contactCode: string;
  daemonPid: number | null;
  daemonIdentity: string | null;
  suspended: boolean;
  signal?: AbortSignal;
}

export interface RuntimeRecoveryProcessOptions {
  cliEntrypoint?: string;
  holdAfterSetup?: boolean;
  holdRelayAfterSpawn?: boolean;
  keepArtifacts?: boolean;
  nodeExecutable?: string;
  platformLabel?: string;
  readyFile?: string;
  signal?: AbortSignal;
}

export interface RuntimeRecoveryProcessReport {
  ok: true;
  platform: string;
  architecture: string;
  node: string;
  package_version: string;
  root: string | null;
  runtimes: RuntimeName[];
  scenarios: string[];
  sqlite_integrity: string[];
  relay_restart_count: number;
  daemon_restart_count: number;
}

const defaultCliEntrypoint = resolve(
  fileURLToPath(new URL("../cli/commons.js", import.meta.url)),
);
const attentionPrefix = "Commons attention:";

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function object(value: unknown, label: string): JsonObject {
  assert.ok(isObject(value), `${label} must be a JSON object`);
  return value;
}

function text(value: unknown, label: string): string {
  assert.equal(typeof value, "string", `${label} must be a string`);
  return String(value);
}

function integer(value: unknown, label: string): number {
  assert.ok(Number.isSafeInteger(value), `${label} must be a safe integer`);
  return Number(value);
}

function linuxProcessStat(pid: number): {state: string; started: string} | null {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${String(pid)}/stat`, "utf8").trim();
    const commandEnd = stat.lastIndexOf(")");
    if (commandEnd < 0) return null;
    const fields = stat.slice(commandEnd + 1).trim().split(/\s+/u);
    const state = fields[0];
    const started = fields[19];
    return state && started ? {state, started} : null;
  } catch {
    return null;
  }
}

function trustedPs(argv: readonly string[]): CommandResult | null {
  const executable = ["/bin/ps", "/usr/bin/ps"].find(existsSync);
  if (executable === undefined) return null;
  const result = spawnSync(executable, argv, {
    encoding: "utf8",
    env: {LANG: "C", LC_ALL: "C", PATH: "/usr/bin:/bin"},
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 1_000,
  });
  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
}

function processState(pid: number): string | null {
  const linux = linuxProcessStat(pid);
  if (linux !== null) return linux.state;
  const result = trustedPs(["-p", String(pid), "-o", "stat="]);
  return result?.status === 0 ? result.stdout.trim().split(/\s+/u)[0] ?? null : null;
}

function processIdentity(pid: number): string | null {
  return inspectProcess(pid).token;
}

function sameProcess(pid: number, identity: string | null): boolean {
  return identity !== null && processIdentity(pid) === identity;
}

async function waitFor(
  description: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMilliseconds = 20_000,
  signal?: AbortSignal,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (await predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`timed out waiting for ${description}`);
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
  assert.ok(address && typeof address !== "string", "port reservation returned no TCP address");
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => error ? reject(error) : resolvePromise()),
  );
  return address.port;
}

function capture(child: ChildProcess): {stdout(): string; stderr(): string} {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  return {stdout: () => stdout, stderr: () => stderr};
}

async function stopChild(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exitPromise = new Promise<boolean>((resolvePromise) => {
    child.once("exit", () => resolvePromise(true));
    if (child.exitCode !== null || child.signalCode !== null) resolvePromise(true);
  });
  child.kill(signal);
  const boundedExit = async (): Promise<boolean> => {
    let timer: NodeJS.Timeout | null = null;
    return Promise.race([
      exitPromise,
      new Promise<boolean>((resolvePromise) => {
        timer = setTimeout(() => resolvePromise(false), 3_000);
      }),
    ]).finally(() => {
      if (timer !== null) clearTimeout(timer);
    });
  };
  const exited = await boundedExit();
  if (exited) return;
  child.kill("SIGKILL");
  const killed = await boundedExit();
  if (!killed) throw new Error(`process ${String(child.pid)} did not exit after SIGKILL`);
}

function runProcess(
  nodeExecutable: string,
  cliEntrypoint: string,
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
  cwd: string,
  input?: string,
): CommandResult {
  const result = spawnSync(nodeExecutable, [cliEntrypoint, ...argv], {
    cwd,
    encoding: "utf8",
    env: environment,
    input,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  return {status: result.status, stdout: result.stdout, stderr: result.stderr};
}

function runJson(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: Pick<RuntimeHarness, "environment" | "workspace">,
  argv: readonly string[],
): JsonObject | unknown[] {
  const result = runProcess(
    nodeExecutable,
    cliEntrypoint,
    [...argv, "--json"],
    harness.environment,
    harness.workspace,
  );
  assert.equal(
    result.status,
    0,
    `commons ${argv.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout) as JsonObject | unknown[];
}

function runJsonFailure(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: Pick<RuntimeHarness, "environment" | "workspace">,
  argv: readonly string[],
): JsonObject {
  const result = runProcess(
    nodeExecutable,
    cliEntrypoint,
    [...argv, "--json"],
    harness.environment,
    harness.workspace,
  );
  assert.notEqual(
    result.status,
    0,
    `commons ${argv.join(" ")} unexpectedly succeeded`,
  );
  assert.equal(result.stderr, "");
  return object(JSON.parse(result.stdout), `failed commons ${argv.join(" ")}`);
}

function hookArguments(runtime: RuntimeName, expectedEvent?: string): string[] {
  const marker = runtime === "codex"
    ? "commons-runtime-codex-v1"
    : runtime === "claude-code"
      ? "commons-runtime-claude-v1"
      : "commons-runtime-cline-v1";
  return [
    "--json",
    "runtime",
    "hook",
    "--target",
    runtime,
    "--managed-by",
    marker,
    ...(expectedEvent === undefined ? [] : ["--expected-event", expectedEvent]),
  ];
}

function clinePayload(harness: RuntimeHarness, event: "agent_start" | "agent_resume"): JsonObject {
  return {
    clineVersion: "3.0.51",
    hookName: event,
    timestamp: new Date().toISOString(),
    taskId: `${harness.sessionId}-task`,
    sessionContext: {rootSessionId: harness.sessionId},
    workspaceRoots: [harness.workspace],
    userId: "runtime-recovery-private-user",
    agent_id: harness.nativeAgentId,
    parent_agent_id: null,
  };
}

function lifecycleInvocation(harness: RuntimeHarness, resume: boolean): {
  argv: string[];
  input: JsonObject;
} {
  if (harness.runtime === "codex") {
    return {
      argv: hookArguments("codex"),
      input: {
        session_id: harness.sessionId,
        transcript_path: null,
        cwd: harness.workspace,
        hook_event_name: "SessionStart",
        source: resume ? "resume" : "startup",
      },
    };
  }
  if (harness.runtime === "claude-code") {
    return {
      argv: hookArguments("claude-code", "SessionStart"),
      input: {
        session_id: harness.sessionId,
        transcript_path: "/private/runtime-recovery-transcript.jsonl",
        cwd: harness.workspace,
        hook_event_name: "SessionStart",
        source: resume ? "resume" : "startup",
        model: "private-runtime-recovery-model",
      },
    };
  }
  return {
    argv: hookArguments("cline", resume ? "agent_resume" : "agent_start"),
    input: clinePayload(harness, resume ? "agent_resume" : "agent_start"),
  };
}

function invokeLifecycle(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
  resume: boolean,
): JsonObject {
  const invocation = lifecycleInvocation(harness, resume);
  const result = runProcess(
    nodeExecutable,
    cliEntrypoint,
    invocation.argv,
    harness.environment,
    harness.workspace,
    JSON.stringify(invocation.input),
  );
  assert.equal(
    result.status,
    0,
    `${harness.runtime} lifecycle hook failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return object(JSON.parse(result.stdout), `${harness.runtime} lifecycle output`);
}

function allStrings(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(allStrings);
  if (isObject(value)) return Object.values(value).flatMap(allStrings);
  return [];
}

function contextFrom(value: unknown): string {
  return allStrings(value).filter((candidate) =>
    candidate.includes("Commons preflight complete") || candidate.includes(attentionPrefix)
  ).join("\n");
}

function assertPrivateBodyAbsent(value: unknown, privateBody: string): void {
  assert.equal(
    allStrings(value).some((candidate) => candidate.includes(privateBody)),
    false,
    "hook output exposed private message content",
  );
}

function agentIdFrom(value: unknown): string {
  const match = /Agent ID: (agent_[a-z0-9]+)/u.exec(contextFrom(value));
  assert.ok(match?.[1], "runtime hook output omitted the stable Commons Agent ID");
  return match[1];
}

async function waitForSubscription(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
): Promise<void> {
  await waitFor(`${harness.runtime} subscription worker`, () => {
    try {
      const status = object(
        runJson(nodeExecutable, cliEntrypoint, harness, ["remote", "subscribe", "status"]),
        "subscription status",
      );
      const subscriptions = object(status["subscriptions"], "subscriptions");
      return subscriptions["running"] === 1 && subscriptions["degraded"] === 0;
    } catch {
      return false;
    }
  }, 20_000, harness.signal);
}

async function waitForAttention(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
  expectedCount: number,
  privateBody: string,
): Promise<JsonObject> {
  let latest: JsonObject = {};
  await waitFor(`${harness.runtime} durable next-turn attention`, () => {
    latest = invokeLifecycle(nodeExecutable, cliEntrypoint, harness, true);
    assertPrivateBodyAbsent(latest, privateBody);
    const context = contextFrom(latest);
    return context.includes(
      `${attentionPrefix} ${String(expectedCount)} new durable coordination`,
    );
  }, 20_000, harness.signal);
  return latest;
}

function inboxItems(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
): JsonObject[] {
  const value = runJson(nodeExecutable, cliEntrypoint, harness, [
    "remote",
    "msg",
    "inbox",
    "--agent",
    harness.agentId,
    "--unread-only",
    "--items-only",
  ]);
  assert.ok(Array.isArray(value), "remote inbox items must be an array");
  return value.map((item) => object(item, "inbox item"));
}

function acknowledge(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
  messageId: string,
): void {
  const ack = object(runJson(nodeExecutable, cliEntrypoint, harness, [
    "remote",
    "msg",
    "ack",
    messageId,
    "--agent",
    harness.agentId,
  ]), "message acknowledgement");
  assert.equal(ack["newly_acked"], true);
}

async function sendAndDeliver(
  nodeExecutable: string,
  cliEntrypoint: string,
  sender: RuntimeHarness,
  recipient: RuntimeHarness,
  body: string,
  thread?: string,
): Promise<JsonObject> {
  const message = object(runJson(nodeExecutable, cliEntrypoint, sender, [
    "remote",
    "msg",
    "send",
    recipient.contactCode,
    body,
    "--sender",
    sender.agentId,
    "--type",
    "context",
    ...(thread === undefined ? [] : ["--thread", thread]),
  ]), "direct message");
  await waitForAttention(nodeExecutable, cliEntrypoint, recipient, 1, body);
  const messageId = text(message["message_id"], "message_id");
  const received = inboxItems(nodeExecutable, cliEntrypoint, recipient)
    .find((candidate) => candidate["message_id"] === messageId);
  assert.ok(received, `${recipient.runtime} inbox omitted ${messageId}`);
  assert.equal(received["body"], body);
  acknowledge(nodeExecutable, cliEntrypoint, recipient, messageId);
  return message;
}

function trackDaemon(harness: RuntimeHarness, pid: number): void {
  const identity = processIdentity(pid);
  assert.ok(identity, `${harness.runtime} daemon process identity is unavailable`);
  harness.daemonPid = pid;
  harness.daemonIdentity = identity;
}

async function restartDaemon(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
): Promise<void> {
  const started = object(
    runJson(nodeExecutable, cliEntrypoint, harness, ["daemon", "start"]),
    "daemon start",
  );
  trackDaemon(harness, integer(started["pid"], "daemon pid"));
  harness.suspended = false;
  await waitForSubscription(nodeExecutable, cliEntrypoint, harness);
}

async function stopDaemon(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
): Promise<void> {
  const pid = harness.daemonPid;
  const identity = harness.daemonIdentity;
  if (pid !== null && harness.suspended && sameProcess(pid, identity)) {
    try {
      process.kill(pid, "SIGCONT");
    } catch {
      // The daemon may already have exited.
    }
    harness.suspended = false;
  }
  try {
    runJson(nodeExecutable, cliEntrypoint, harness, ["daemon", "stop"]);
  } catch {
    // The identity-fenced fallback below owns cleanup after a failed control request.
  }
  if (pid !== null && sameProcess(pid, identity)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch (error: unknown) {
      if (
        error === null
        || typeof error !== "object"
        || !("code" in error)
        || error.code !== "ESRCH"
      ) {
        throw error;
      }
    }
    await waitFor(
      `${harness.runtime} daemon exit`,
      () => !sameProcess(pid, identity),
      5_000,
    );
  }
  harness.daemonPid = null;
  harness.daemonIdentity = null;
}

function rewindCursor(harness: RuntimeHarness): void {
  const path = join(harness.home, "state", "event-cursors.json");
  const configuration = object(JSON.parse(readFileSync(path, "utf8")), "event cursor config");
  const cursors = object(configuration["cursors"], "event cursors");
  assert.ok(Object.keys(cursors).length > 0, "event cursor file contained no subscriber cursor");
  for (const entry of Object.values(cursors)) {
    const cursor = object(entry, "event cursor");
    cursor["event_id"] = 0;
    cursor["event_hash"] = null;
    cursor["updated_at"] = new Date().toISOString();
  }
  writeFileSync(path, `${JSON.stringify(configuration, null, 2)}\n`, {mode: 0o600});
  chmodSync(path, 0o600);
}

interface WakeNotificationEvidence {
  message_id: string;
  state: string;
  attempt_count: number;
}

function wakeNotificationEvidence(harness: RuntimeHarness): Map<string, WakeNotificationEvidence> {
  const path = join(harness.home, "state", "runtime-wakes.db");
  const database = new Database(path, {fileMustExist: true, readonly: true});
  try {
    const rows = database.prepare(
      `SELECT message_id, state, attempt_count
       FROM runtime_wake_notifications
       WHERE agent_id = ?
       ORDER BY message_id`,
    ).all(harness.agentId) as WakeNotificationEvidence[];
    return new Map(rows.map((row) => [row.message_id, row]));
  } finally {
    database.close();
  }
}

function assertNoDurableAttention(value: unknown): void {
  assert.equal(
    contextFrom(value).includes(attentionPrefix),
    false,
    "runtime hook repeated already delivered attention",
  );
}

function verifySqlite(path: string): string {
  assert.ok(existsSync(path), `SQLite database is missing: ${path}`);
  assert.ok(statSync(path).size > 0, `SQLite database is empty: ${path}`);
  const database = new Database(path, {fileMustExist: true, readonly: true});
  try {
    assert.equal(database.pragma("integrity_check", {simple: true}), "ok");
  } finally {
    database.close();
  }
  return path;
}

function runtimeHarness(
  runtime: RuntimeName,
  root: string,
  daemonPort: number,
  relayUrl: string,
  token: string,
  signal?: AbortSignal,
): RuntimeHarness {
  const home = join(root, `${runtime}-commons-home`);
  const userHome = join(root, `${runtime}-user-home`);
  const workspace = join(root, "workspaces", runtime);
  mkdirSync(home, {recursive: true});
  mkdirSync(userHome, {recursive: true});
  mkdirSync(workspace, {recursive: true});
  return {
    runtime,
    home,
    userHome,
    workspace,
    daemonPort,
    sessionId: `recovery-${runtime}-${randomUUID()}`,
    nativeAgentId: `native-${runtime}-${randomUUID()}`,
    agentId: "",
    contactCode: "",
    daemonPid: null,
    daemonIdentity: null,
    suspended: false,
    ...(signal === undefined ? {} : {signal}),
    environment: {
      ...process.env,
      HOME: userHome,
      USERPROFILE: userHome,
      COMMONS_HOME: home,
      COMMONS_RELAY_TOKEN: token,
      COMMONS_DAEMON_PORT: String(daemonPort),
      COMMONS_DAEMON_START_TIMEOUT: "5",
      COMMONS_SUBSCRIBER_REFRESH_MS: "25",
      COMMONS_SUBSCRIBER_STREAM_TIMEOUT_MS: "500",
      COMMONS_RUNTIME_WAKE_POLL_MS: "25",
      COMMONS_AGENT_RUNTIME: runtime,
      CLAUDE_CONFIG_DIR: join(userHome, ".claude"),
      CLINE_DIR: join(userHome, ".cline"),
      COMMONS_TEST_RELAY_URL: relayUrl,
    },
  };
}

function configureRuntime(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
  relayUrl: string,
): void {
  runJson(nodeExecutable, cliEntrypoint, harness, [
    "user",
    "set",
    "--name",
    "Recovery Tester",
  ]);
  runJson(nodeExecutable, cliEntrypoint, harness, [
    "remote",
    "add",
    "default",
    "--url",
    relayUrl,
    "--token-env",
    "COMMONS_RELAY_TOKEN",
    "--project",
    "runtime-recovery",
  ]);
  runJson(nodeExecutable, cliEntrypoint, harness, [
    "scope",
    "enroll",
    "--workspace",
    harness.workspace,
    "--mode",
    "remote",
    "--remote",
    "default",
    "--project",
    "runtime-recovery",
    "--scope",
    `runtime-recovery-${harness.runtime}`,
  ]);
  const startup = invokeLifecycle(nodeExecutable, cliEntrypoint, harness, false);
  harness.agentId = agentIdFrom(startup);
  const agents = runJson(nodeExecutable, cliEntrypoint, harness, [
    "remote",
    "agent",
    "list",
  ]);
  assert.ok(Array.isArray(agents), "remote agent list must be an array");
  const registered = agents.map((value) => object(value, "remote Agent"))
    .find((candidate) => candidate["agent_id"] === harness.agentId);
  assert.ok(registered, `${harness.runtime} startup Agent was not registered with Relay`);
  assert.equal(registered["runtime"], harness.runtime);
  harness.contactCode = text(registered["contact_code"], "Agent contact code");
}

async function addSubscription(
  nodeExecutable: string,
  cliEntrypoint: string,
  harness: RuntimeHarness,
): Promise<void> {
  const added = object(runJson(nodeExecutable, cliEntrypoint, harness, [
    "remote",
    "subscribe",
    "add",
    "--agent",
    harness.agentId,
  ]), "subscription add");
  const daemon = object(added["daemon"], "subscription daemon");
  trackDaemon(harness, integer(daemon["pid"], "subscription daemon pid"));
  await waitForSubscription(nodeExecutable, cliEntrypoint, harness);
}

export async function runRuntimeRecoveryProcessMatrix(
  options: RuntimeRecoveryProcessOptions = {},
): Promise<RuntimeRecoveryProcessReport> {
  assert.notEqual(process.platform, "win32", "runtime recovery matrix targets macOS and Linux");
  options.signal?.throwIfAborted();
  const nodeExecutable = resolve(options.nodeExecutable ?? process.execPath);
  const cliEntrypoint = resolve(options.cliEntrypoint ?? defaultCliEntrypoint);
  assert.ok(existsSync(cliEntrypoint), `Commons CLI entrypoint is missing: ${cliEntrypoint}`);
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-recovery-"));
  const relayHome = join(root, "relay-home");
  mkdirSync(relayHome, {recursive: true});
  const relayPort = await reservePort();
  const daemonPorts = await Promise.all([reservePort(), reservePort(), reservePort()]);
  const relayUrl = `http://127.0.0.1:${String(relayPort)}`;
  const token = `runtime-recovery-${randomUUID()}`;
  const runtimes: RuntimeName[] = ["codex", "claude-code", "cline"];
  const harnesses = runtimes.map((runtime, index) => runtimeHarness(
    runtime,
    root,
    daemonPorts[index] ?? 0,
    relayUrl,
    token,
    options.signal,
  ));
  let relay: ChildProcess | null = null;
  let relayRestartCount = 0;
  let daemonRestartCount = 0;
  let succeeded = false;
  let primaryError: unknown = null;

  const writeReady = (): void => {
    if (!options.readyFile) return;
    const path = resolve(options.readyFile);
    const temporary = `${path}.${String(process.pid)}.tmp`;
    writeFileSync(temporary, `${JSON.stringify({
      root,
      relay_pid: relay?.pid ?? null,
      relay_identity: relay?.pid ? processIdentity(relay.pid) : null,
      daemons: harnesses.map((harness) => ({
        pid: harness.daemonPid,
        identity: harness.daemonIdentity,
      })),
    })}\n`, {mode: 0o600});
    renameSync(temporary, path);
  };

  const startRelay = async (): Promise<ChildProcess> => {
    const child = spawn(
      nodeExecutable,
      [cliEntrypoint, "relay", "serve", "--host", "127.0.0.1", "--port", String(relayPort)],
      {
        cwd: relayHome,
        env: {...process.env, COMMONS_HOME: relayHome, COMMONS_RELAY_TOKEN: token},
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const output = capture(child);
    const childPid = child.pid;
    const childIdentity = childPid === undefined ? null : processIdentity(childPid);
    if (childPid === undefined || childIdentity === null) {
      await stopChild(child);
      throw new Error("Relay process identity is unavailable after spawn");
    }
    relay = child;
    writeReady();
    try {
      if (options.holdRelayAfterSpawn) {
        await waitFor("Relay startup interruption", () => false, 300_000, options.signal);
      }
      await waitFor("Relay process to listen", () => {
        if (output.stdout().includes("commons relay listening")) return true;
        if (child.exitCode !== null || child.signalCode !== null) {
          throw new Error(`Relay exited early\n${output.stdout()}\n${output.stderr()}`);
        }
        return false;
      }, 20_000, options.signal);
      return child;
    } catch (error: unknown) {
      let cleanupError: unknown = null;
      try {
        await stopChild(child);
      } catch (stoppingError: unknown) {
        cleanupError = stoppingError;
      }
      if (cleanupError === null) {
        if (relay === child) relay = null;
        writeReady();
      }
      if (cleanupError !== null) {
        throw new AggregateError([error, cleanupError], "Relay startup and cleanup failed");
      }
      throw error;
    }
  };

  try {
    relay = await startRelay();
    writeReady();
    for (const harness of harnesses) {
      configureRuntime(nodeExecutable, cliEntrypoint, harness, relayUrl);
      await addSubscription(nodeExecutable, cliEntrypoint, harness);
      assert.ok(harness.daemonPid !== null);
      writeReady();
    }
    if (options.holdAfterSetup) {
      await waitFor(
        "runtime recovery interruption",
        () => false,
        300_000,
        options.signal,
      );
    }
    const codex = harnesses[0];
    const claude = harnesses[1];
    const cline = harnesses[2];
    assert.ok(codex && claude && cline);

    const firstBody = `private-direct-handoff-${randomUUID()}`;
    const first = await sendAndDeliver(
      nodeExecutable,
      cliEntrypoint,
      codex,
      claude,
      firstBody,
    );
    const replyBody = `private-thread-reply-${randomUUID()}`;
    const reply = await sendAndDeliver(
      nodeExecutable,
      cliEntrypoint,
      claude,
      cline,
      replyBody,
      text(first["thread_id"], "handoff thread_id"),
    );
    assert.equal(reply["thread_id"], first["thread_id"]);

    assert.ok(claude.daemonPid !== null);
    const preSuspendEvidence = wakeNotificationEvidence(claude);
    process.kill(claude.daemonPid, "SIGSTOP");
    claude.suspended = true;
    await waitFor(
      "Claude Code daemon to enter stopped state",
      () => processState(claude.daemonPid ?? 0)?.startsWith("T") === true,
      5_000,
      claude.signal,
    );
    const sleepBody = `private-sleep-wake-${randomUUID()}`;
    const sleepingMessage = object(runJson(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "msg",
      "send",
      claude.contactCode,
      sleepBody,
      "--sender",
      codex.agentId,
      "--type",
      "status",
    ]), "sleep/wake message");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
    assert.deepEqual(
      wakeNotificationEvidence(claude),
      preSuspendEvidence,
      "suspended daemon persisted attention before SIGCONT",
    );
    process.kill(claude.daemonPid, "SIGCONT");
    claude.suspended = false;
    await waitForSubscription(nodeExecutable, cliEntrypoint, claude);
    await waitForAttention(nodeExecutable, cliEntrypoint, claude, 1, sleepBody);
    acknowledge(
      nodeExecutable,
      cliEntrypoint,
      claude,
      text(sleepingMessage["message_id"], "sleep/wake message_id"),
    );

    assert.ok(cline.daemonPid !== null);
    const crashedClinePid = cline.daemonPid;
    const crashedClineIdentity = cline.daemonIdentity;
    process.kill(crashedClinePid, "SIGKILL");
    await waitFor(
      "Cline daemon crash",
      () => !sameProcess(crashedClinePid, crashedClineIdentity),
      20_000,
      cline.signal,
    );
    cline.daemonPid = null;
    cline.daemonIdentity = null;
    writeReady();
    const crashBody = `private-crash-recovery-${randomUUID()}`;
    const crashMessage = object(runJson(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "msg",
      "send",
      cline.contactCode,
      crashBody,
      "--sender",
      codex.agentId,
      "--type",
      "status",
    ]), "crash recovery message");
    await restartDaemon(nodeExecutable, cliEntrypoint, cline);
    writeReady();
    daemonRestartCount += 1;
    assert.ok(cline.daemonPid !== null);
    await waitForAttention(nodeExecutable, cliEntrypoint, cline, 1, crashBody);
    acknowledge(
      nodeExecutable,
      cliEntrypoint,
      cline,
      text(crashMessage["message_id"], "crash message_id"),
    );

    assert.ok(relay);
    await stopChild(relay, "SIGKILL");
    relay = null;
    writeReady();
    relay = await startRelay();
    writeReady();
    relayRestartCount += 1;
    for (const harness of harnesses) {
      await waitForSubscription(nodeExecutable, cliEntrypoint, harness);
    }
    const relayBody = `private-relay-restart-${randomUUID()}`;
    const relayMessage = await sendAndDeliver(
      nodeExecutable,
      cliEntrypoint,
      cline,
      codex,
      relayBody,
    );
    assert.ok(relayMessage["message_id"]);

    await stopDaemon(nodeExecutable, cliEntrypoint, codex);
    writeReady();
    const preReplayEvidence = wakeNotificationEvidence(codex);
    rewindCursor(codex);
    const staleCursorBody = `private-stale-cursor-${randomUUID()}`;
    const staleCursorMessage = object(runJson(nodeExecutable, cliEntrypoint, claude, [
      "remote",
      "msg",
      "send",
      codex.contactCode,
      staleCursorBody,
      "--sender",
      claude.agentId,
      "--type",
      "status",
    ]), "stale cursor message");
    await restartDaemon(nodeExecutable, cliEntrypoint, codex);
    writeReady();
    daemonRestartCount += 1;
    assert.ok(codex.daemonPid !== null);
    await waitForAttention(nodeExecutable, cliEntrypoint, codex, 1, staleCursorBody);
    const postReplayEvidence = wakeNotificationEvidence(codex);
    for (const [messageId, previous] of preReplayEvidence) {
      const current = postReplayEvidence.get(messageId);
      assert.ok(current, `stale-cursor replay removed historical notification ${messageId}`);
      assert.equal(
        current.attempt_count,
        previous.attempt_count,
        `stale-cursor replay redelivered historical notification ${messageId}`,
      );
    }
    const staleCursorMessageId = text(staleCursorMessage["message_id"], "stale cursor message_id");
    const newEvidence = postReplayEvidence.get(staleCursorMessageId);
    assert.ok(newEvidence, "stale-cursor replay omitted the new notification evidence");
    assert.equal(newEvidence.attempt_count, 1);
    acknowledge(
      nodeExecutable,
      cliEntrypoint,
      codex,
      staleCursorMessageId,
    );
    const postAckHook = invokeLifecycle(nodeExecutable, cliEntrypoint, codex, true);
    assertPrivateBodyAbsent(postAckHook, staleCursorBody);
    assertNoDurableAttention(postAckHook);

    const resource = "deploy-slot:runtime-recovery/staging";
    const lease = object(runJson(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "lease",
      "acquire",
      resource,
      "--mode",
      "exclusive",
      "--ttl",
      "1m",
      "--reason",
      "runtime recovery matrix",
      "--agent",
      codex.agentId,
    ]), "acquired lease");
    const leaseId = text(lease["lease_id"], "lease_id");
    const firstEpoch = integer(lease["fencing_epoch"], "fencing_epoch");
    const conflict = runJsonFailure(nodeExecutable, cliEntrypoint, claude, [
      "remote",
      "lease",
      "acquire",
      resource,
      "--mode",
      "exclusive",
      "--agent",
      claude.agentId,
    ]);
    assert.equal(conflict["error_code"], "lease_conflict");
    const renewed = object(runJson(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "lease",
      "renew",
      leaseId,
      "--ttl",
      "2h",
      "--agent",
      codex.agentId,
      "--fencing-epoch",
      String(firstEpoch),
    ]), "renewed lease");
    assert.equal(renewed["ttl_seconds"], 7_200);
    const staleRelease = runJsonFailure(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "lease",
      "release",
      leaseId,
      "--agent",
      codex.agentId,
      "--fencing-epoch",
      String(firstEpoch + 1),
    ]);
    assert.ok(
      ["stale_fencing_epoch", "lease_fencing_mismatch", "lease_release_denied"].includes(
        String(staleRelease["error_code"]),
      ),
      `unexpected stale release error: ${JSON.stringify(staleRelease)}`,
    );
    const released = object(runJson(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "lease",
      "release",
      leaseId,
      "--agent",
      codex.agentId,
      "--fencing-epoch",
      String(firstEpoch),
    ]), "released lease");
    assert.equal(released["newly_released"], true);
    const takeover = object(runJson(nodeExecutable, cliEntrypoint, claude, [
      "remote",
      "lease",
      "acquire",
      resource,
      "--mode",
      "exclusive",
      "--ttl",
      "1m",
      "--agent",
      claude.agentId,
    ]), "takeover lease");
    const takeoverEpoch = integer(takeover["fencing_epoch"], "takeover fencing_epoch");
    assert.ok(takeoverEpoch > firstEpoch);
    const oldHolderRelease = runJsonFailure(nodeExecutable, cliEntrypoint, codex, [
      "remote",
      "lease",
      "release",
      text(takeover["lease_id"], "takeover lease_id"),
      "--agent",
      codex.agentId,
      "--fencing-epoch",
      String(firstEpoch),
    ]);
    const oldHolderReleaseCode = String(oldHolderRelease["error_code"]);
    assert.ok(
      [
        "stale_fencing_epoch",
        "lease_fencing_mismatch",
        "lease_release_denied",
        "lease_holder_mismatch",
        "policy_denied",
      ].includes(
        oldHolderReleaseCode,
      ),
      `unexpected old-holder release error: ${JSON.stringify(oldHolderRelease)}`,
    );
    if (oldHolderReleaseCode === "policy_denied") {
      assert.equal(oldHolderRelease["error"], "lease holder mismatch");
    }
    const active = runJson(nodeExecutable, cliEntrypoint, claude, [
      "remote",
      "lease",
      "list",
      "--active",
    ]);
    assert.ok(Array.isArray(active));
    assert.ok(active.some((value) => object(value, "active lease")["lease_id"] === takeover["lease_id"]));
    runJson(nodeExecutable, cliEntrypoint, claude, [
      "remote",
      "lease",
      "release",
      text(takeover["lease_id"], "takeover lease_id"),
      "--agent",
      claude.agentId,
      "--fencing-epoch",
      String(takeoverEpoch),
    ]);

    const sqlitePaths = [
      join(relayHome, "relay", "relay.db"),
      ...harnesses.flatMap((harness) => [
        join(harness.home, "state", "remote-subscriptions.db"),
        join(harness.home, "state", "runtime-hooks.db"),
        join(harness.home, "state", "runtime-wakes.db"),
      ]),
    ];
    const integrity = sqlitePaths.map(verifySqlite);
    const version = object(
      runJson(nodeExecutable, cliEntrypoint, codex, ["version"]),
      "Commons version",
    );
    succeeded = true;
    return {
      ok: true,
      platform: options.platformLabel ?? process.platform,
      architecture: process.arch,
      node: process.version,
      package_version: text(version["version"], "Commons version"),
      root: options.keepArtifacts ? root : null,
      runtimes,
      scenarios: [
        "threaded-direct-message-handoff",
        "daemon-suspend-resume",
        "daemon-sigkill-restart",
        "relay-sigkill-restart",
        "stale-cursor-replay-deduplication",
        "durable-next-turn-attention",
        "lease-conflict",
        "lease-renewal",
        "fenced-release",
        "post-release-takeover",
      ],
      sqlite_integrity: integrity.map((path) => path.slice(root.length + 1)),
      relay_restart_count: relayRestartCount,
      daemon_restart_count: daemonRestartCount,
    };
  } catch (error: unknown) {
    primaryError = error;
    throw error;
  } finally {
    const cleanupErrors: unknown[] = [];
    for (const harness of harnesses) {
      try {
        await stopDaemon(nodeExecutable, cliEntrypoint, harness);
      } catch (error: unknown) {
        cleanupErrors.push(error);
      }
    }
    if (relay) {
      try {
        await stopChild(relay);
      } catch (error: unknown) {
        cleanupErrors.push(error);
      }
    }
    if (cleanupErrors.length > 0) {
      succeeded = false;
      for (const error of cleanupErrors) {
        process.stderr.write(
          `Runtime recovery cleanup failed: ${error instanceof Error ? error.message : String(error)}\n`,
        );
      }
      if (primaryError === null) {
        throw new AggregateError(cleanupErrors, "runtime recovery cleanup failed");
      }
    }
    if (!options.keepArtifacts && succeeded) rmSync(root, {force: true, recursive: true});
    if (!succeeded) {
      process.stderr.write(`Runtime recovery artifacts retained at ${root}\n`);
    }
  }
}
