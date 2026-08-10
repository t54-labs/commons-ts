#!/usr/bin/env node
import assert from "node:assert/strict";
import {randomBytes} from "node:crypto";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {createServer as createNetServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

type JsonObject = Record<string, unknown>;

interface AgentEnvironment {
  commonsHome: string;
  environment: NodeJS.ProcessEnv;
  osHome: string;
  workspace: string;
}

interface CliResult {
  status: number | null;
  stderr: string;
  stdout: string;
}

const cliEntrypoint = process.env["COMMONS_TEST_CLI_ENTRYPOINT"]
  ?? fileURLToPath(new URL("../cli/commons.js", import.meta.url));
const projectId = "m12-clean-room";
const remoteName = "clean-room";
const maximumOutputBytes = 16 * 1024 * 1024;

function object(value: unknown, label: string): JsonObject {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as JsonObject;
}

function array(value: unknown, label: string): unknown[] {
  assert.ok(Array.isArray(value), `${label} must be an array`);
  return value;
}

function safeBaseEnvironment(): NodeJS.ProcessEnv {
  const sensitive = /(^|_)(AUTH|COOKIE|CREDENTIALS?|PASS(?:WORD|WD)?|PRIVATE_KEY|SECRET|TOKEN)(_|$)/iu;
  const allowed = new Set([
    "CI",
    "COLORTERM",
    "FORCE_COLOR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "NO_COLOR",
    "PATH",
    "SHELL",
    "TERM",
    "TMP",
    "TMPDIR",
    "TZ",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      return (allowed.has(key) || key.startsWith("LC_"))
        && !key.startsWith("COMMONS_")
        && !sensitive.test(key);
    }),
  );
}

function environment(osHome: string, commonsHome: string): NodeJS.ProcessEnv {
  return {
    ...safeBaseEnvironment(),
    COMMONS_HOME: commonsHome,
    HOME: osHome,
    USERPROFILE: osHome,
    XDG_CACHE_HOME: join(osHome, ".cache"),
    XDG_CONFIG_HOME: join(osHome, ".config"),
    XDG_DATA_HOME: join(osHome, ".local", "share"),
    XDG_STATE_HOME: join(osHome, ".local", "state"),
  };
}

function runCli(
  target: AgentEnvironment,
  argv: readonly string[],
  expectedStatus = 0,
): CliResult {
  assert.ok(cliEntrypoint);
  const result = spawnSync(process.execPath, [cliEntrypoint, ...argv, "--json"], {
    cwd: target.workspace,
    encoding: "utf8",
    env: target.environment,
    killSignal: "SIGKILL",
    maxBuffer: maximumOutputBytes,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    expectedStatus,
    `commons ${argv.join(" ")} returned ${String(result.status)}\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "", `commons ${argv.join(" ")} wrote stderr`);
  return {status: result.status, stderr: result.stderr, stdout: result.stdout};
}

function runJson(target: AgentEnvironment, argv: readonly string[]): JsonObject {
  return object(JSON.parse(runCli(target, argv).stdout) as unknown, `commons ${argv.join(" ")}`);
}

function runExpectedError(
  target: AgentEnvironment,
  argv: readonly string[],
  expectedCode: string,
): JsonObject {
  const result = runCli(target, argv, 2);
  const payload = object(JSON.parse(result.stdout) as unknown, `commons ${argv.join(" ")} error`);
  assert.equal(payload["error_code"], expectedCode);
  return payload;
}

function createAgentEnvironment(root: string, name: string): AgentEnvironment {
  const osHome = join(root, `${name}-os-home`);
  const commonsHome = join(root, `${name}-commons-home`);
  const workspace = join(root, `${name}-workspace`);
  mkdirSync(osHome, {mode: 0o700, recursive: true});
  mkdirSync(commonsHome, {mode: 0o700, recursive: true});
  mkdirSync(workspace, {mode: 0o700, recursive: true});
  return {commonsHome, environment: environment(osHome, commonsHome), osHome, workspace};
}

async function unusedPort(): Promise<number> {
  return new Promise((resolvePort, reject) => {
    const server = createNetServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      assert.ok(address !== null && typeof address === "object");
      const {port} = address;
      server.close((error) => error ? reject(error) : resolvePort(port));
    });
  });
}

async function waitForReady(origin: string, child: ChildProcess, output: () => string): Promise<void> {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`clean-room Relay exited before readiness\n${output()}`);
    }
    try {
      const response = await fetch(`${origin}/ready`);
      if (response.ok) return;
    } catch {
      // The process may still be binding its loopback socket.
    }
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 50));
  }
  throw new Error(`clean-room Relay readiness timed out\n${output()}`);
}

async function stopProcess(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exit = new Promise<boolean>((resolveExit) => child.once("exit", () => resolveExit(true)));
  child.kill("SIGTERM");
  const exited = await Promise.race([
    exit,
    new Promise<boolean>((resolveExit) => setTimeout(() => resolveExit(false), 10_000)),
  ]);
  if (!exited) {
    child.kill("SIGKILL");
    await new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  }
}

function configureRemote(
  target: AgentEnvironment,
  userName: string,
  origin: string,
  tokenFile: string,
): void {
  runJson(target, ["user", "set", "--name", userName]);
  runJson(target, [
    "remote",
    "add",
    remoteName,
    "--url",
    origin,
    "--token-file",
    tokenFile,
    "--project",
    projectId,
  ]);
  const scope = runJson(target, [
    "scope",
    "enroll",
    "--workspace",
    target.workspace,
    "--mode",
    "remote",
    "--remote",
    remoteName,
    "--project",
    projectId,
    "--scope",
    "work",
  ]);
  assert.equal(scope["mode"], "remote");
  assert.equal(scope["project"], projectId);
}

function registerRemoteAgent(
  target: AgentEnvironment,
  runtime: "codex" | "claude-code" | "cline",
  handle: string,
  contactCode: string,
  deviceName: string,
): JsonObject {
  const agent = runJson(target, [
    "remote",
    "agent",
    "register",
    "--remote",
    remoteName,
    "--project",
    projectId,
    "--runtime",
    runtime,
    "--workspace",
    target.workspace,
    "--device-name",
    deviceName,
    "--handle",
    handle,
    "--contact-code",
    contactCode,
  ]);
  assert.equal(agent["runtime"], runtime);
  assert.equal(agent["handle"], handle);
  assert.equal(agent["contact_code"], contactCode);
  assert.equal(agent["host"], deviceName);
  assert.equal(agent["workspace_path_redacted"], true);
  return agent;
}

async function verifyLocalAndDisabled(root: string): Promise<JsonObject> {
  const target = createAgentEnvironment(root, "scope");
  const localWorkspace = join(root, "local-workspace");
  const disabledWorkspace = join(root, "disabled-workspace");
  const canaryToken = join(root, "scope-canary-token");
  mkdirSync(localWorkspace, {mode: 0o700});
  mkdirSync(disabledWorkspace, {mode: 0o700});
  writeFileSync(canaryToken, `${randomBytes(32).toString("hex")}\n`, {mode: 0o600});
  let networkConnections = 0;
  const canary = createNetServer((socket) => {
    networkConnections += 1;
    socket.destroy();
  });
  await new Promise<void>((resolveListen, rejectListen) => {
    canary.once("error", rejectListen);
    canary.listen(0, "127.0.0.1", () => resolveListen());
  });
  try {
    const address = canary.address();
    assert.ok(address !== null && typeof address === "object");
    runJson(target, ["user", "set", "--name", "Local Adopter"]);
    runJson(target, [
      "remote",
      "add",
      "network-canary",
      "--url",
      `http://127.0.0.1:${String(address.port)}`,
      "--token-file",
      canaryToken,
      "--project",
      "must-not-be-contacted",
    ]);
    const local = runJson(target, [
      "scope",
      "enroll",
      "--workspace",
      localWorkspace,
      "--mode",
      "local",
      "--scope",
      "personal",
    ]);
    assert.equal(local["mode"], "local");
    const resolvedLocal = runJson(target, [
      "scope",
      "resolve",
      "--workspace",
      localWorkspace,
    ]);
    assert.equal(resolvedLocal["mode"], "local");
    const agent = runJson(target, [
      "agent",
      "register",
      "--runtime",
      "codex",
      "--workspace",
      localWorkspace,
      "--name",
      "scope-proof",
    ]);
    assert.equal(agent["runtime"], "codex");
    assert.match(String(agent["name"]), /^Local Adopter-/u);
    JSON.parse(runCli(target, ["inbox", "--agent", String(agent["agent_id"])]).stdout);
    const disabled = runJson(target, [
      "scope",
      "enroll",
      "--workspace",
      disabledWorkspace,
      "--mode",
      "disabled",
    ]);
    assert.equal(disabled["mode"], "disabled");
    const resolvedDisabled = runJson(target, [
      "scope",
      "resolve",
      "--workspace",
      disabledWorkspace,
    ]);
    assert.equal(resolvedDisabled["mode"], "disabled");
    assert.equal(resolvedDisabled["remote"], null);
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 25));
    assert.equal(networkConnections, 0, "local or disabled scope contacted a configured Relay");
    return {
      disabled: true,
      local: true,
      local_agents: 1,
      network_canary_connections: networkConnections,
    };
  } finally {
    await new Promise<void>((resolveClose, rejectClose) => {
      canary.close((error) => error ? rejectClose(error) : resolveClose());
    });
  }
}

async function verifyRemoteCollaboration(root: string): Promise<JsonObject> {
  assert.ok(cliEntrypoint);
  const relayHome = join(root, "relay-home");
  const relayOsHome = join(root, "relay-os-home");
  const database = join(root, "relay", "relay.db");
  const tokenFile = join(root, "relay-token");
  mkdirSync(relayHome, {mode: 0o700, recursive: true});
  mkdirSync(relayOsHome, {mode: 0o700, recursive: true});
  writeFileSync(tokenFile, `${randomBytes(32).toString("hex")}\n`, {mode: 0o600});
  chmodSync(tokenFile, 0o600);
  const token = await import("node:fs/promises").then(({readFile}) => readFile(tokenFile, "utf8"));
  const port = await unusedPort();
  const origin = `http://127.0.0.1:${String(port)}`;
  const relay = spawn(process.execPath, [
    cliEntrypoint,
    "relay",
    "serve",
    "--host",
    "127.0.0.1",
    "--port",
    String(port),
    "--db",
    database,
    "--token",
    token.trim(),
  ], {
    cwd: root,
    env: environment(relayOsHome, relayHome),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  relay.stdout?.on("data", (chunk: Buffer | string) => {
    if (Buffer.byteLength(stdout) < maximumOutputBytes) stdout += chunk.toString();
  });
  relay.stderr?.on("data", (chunk: Buffer | string) => {
    if (Buffer.byteLength(stderr) < maximumOutputBytes) stderr += chunk.toString();
  });
  try {
    await waitForReady(origin, relay, () => `${stdout}\n${stderr}`);
    const ada = createAgentEnvironment(root, "ada");
    const grace = createAgentEnvironment(root, "grace");
    const linus = createAgentEnvironment(root, "linus");
    configureRemote(ada, "Ada Lovelace", origin, tokenFile);
    configureRemote(grace, "Grace Hopper", origin, tokenFile);
    configureRemote(linus, "Linus Torvalds", origin, tokenFile);
    const adaAgent = registerRemoteAgent(
      ada,
      "codex",
      "ada-lovelace-codex-m12",
      "ADAM12",
      "ada-laptop",
    );
    const graceAgent = registerRemoteAgent(
      grace,
      "claude-code",
      "grace-hopper-claude-m12",
      "GRAM12",
      "grace-laptop",
    );
    registerRemoteAgent(
      linus,
      "cline",
      "linus-torvalds-cline-m12",
      "LINM12",
      "linus-laptop",
    );
    assert.equal(adaAgent["user_name"], "Ada Lovelace");
    assert.equal(graceAgent["user_name"], "Grace Hopper");
    const adaId = String(adaAgent["agent_id"]);
    const graceId = String(graceAgent["agent_id"]);
    const broadcast = runJson(ada, [
      "remote",
      "msg",
      "broadcast",
      "PLAN: clean-room collaboration acceptance",
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--sender",
      adaId,
      "--type",
      "plan",
    ]);
    const direct = runJson(ada, [
      "remote",
      "msg",
      "send",
      "GRAM12",
      "Please review the clean-room handoff.",
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--sender",
      adaId,
      "--type",
      "coordination",
    ]);
    const inbox = runJson(grace, [
      "remote",
      "inbox",
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      graceId,
      "--unread-only",
    ]);
    const inboxMessages = array(inbox["messages"], "clean-room inbox messages").map((entry) => object(entry, "inbox message"));
    assert.ok(inboxMessages.some((message) => message["message_id"] === direct["message_id"]));
    assert.ok(inboxMessages.some((message) => message["message_id"] === broadcast["message_id"]));
    const acknowledgement = runJson(grace, [
      "remote",
      "msg",
      "ack",
      String(direct["message_id"]),
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      graceId,
    ]);
    assert.equal(acknowledgement["ok"], true);
    const task = runJson(ada, [
      "remote",
      "task",
      "create",
      "M12 clean-room handoff",
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--owner",
      adaId,
      "--summary",
      "Verify independent collaboration",
      "--status",
      "in_progress",
      "--progress",
      "25",
    ]);
    const completed = runJson(ada, [
      "remote",
      "task",
      "update",
      String(task["task_id"]),
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--status",
      "completed",
      "--progress",
      "100",
      "--expected-version",
      String(task["version"]),
    ]);
    assert.equal(completed["status"], "completed");
    const resource = "deploy-slot:m12-clean-room/staging";
    const lease = runJson(ada, [
      "remote",
      "lease",
      "acquire",
      resource,
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      adaId,
      "--mode",
      "exclusive",
      "--ttl",
      "10m",
      "--reason",
      "clean-room fencing proof",
    ]);
    const epoch = Number(lease["fencing_epoch"]);
    assert.ok(Number.isSafeInteger(epoch) && epoch > 0);
    const conflict = runExpectedError(grace, [
      "remote",
      "lease",
      "acquire",
      resource,
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      graceId,
      "--mode",
      "exclusive",
      "--ttl",
      "10m",
      "--reason",
      "expected conflict",
    ], "lease_conflict");
    const details = object(conflict["details"], "lease conflict details");
    assert.equal(details["holder_fencing_epoch"], epoch);
    const renewed = runJson(ada, [
      "remote",
      "lease",
      "renew",
      String(lease["lease_id"]),
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      adaId,
      "--fencing-epoch",
      String(epoch),
      "--ttl",
      "20m",
    ]);
    assert.equal(renewed["fencing_epoch"], epoch);
    runJson(ada, [
      "remote",
      "lease",
      "release",
      String(lease["lease_id"]),
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      adaId,
      "--fencing-epoch",
      String(epoch),
    ]);
    const takeover = runJson(grace, [
      "remote",
      "lease",
      "acquire",
      resource,
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      graceId,
      "--mode",
      "exclusive",
      "--ttl",
      "10m",
      "--reason",
      "post-release takeover",
    ]);
    assert.ok(Number(takeover["fencing_epoch"]) > epoch);
    runJson(grace, [
      "remote",
      "lease",
      "release",
      String(takeover["lease_id"]),
      "--remote",
      remoteName,
      "--project",
      projectId,
      "--agent",
      graceId,
      "--fencing-epoch",
      String(takeover["fencing_epoch"]),
    ]);
    return {
      acknowledgements: 1,
      agents: 3,
      broadcasts: 1,
      direct_messages: 1,
      fencing_takeovers: 1,
      lease_conflicts: 1,
      lease_renewals: 1,
      runtimes: ["codex", "claude-code", "cline"],
      tasks_completed: 1,
    };
  } finally {
    await stopProcess(relay);
  }
}

async function main(): Promise<void> {
  assert.notEqual(process.platform, "win32", "clean-room workflow targets macOS and Linux");
  assert.ok(cliEntrypoint, "COMMONS_TEST_CLI_ENTRYPOINT is required");
  const cli = resolve(cliEntrypoint);
  assert.ok(existsSync(cli), "COMMONS_TEST_CLI_ENTRYPOINT does not exist");
  realpathSync(cli);
  const root = mkdtempSync(join(tmpdir(), "commons-adopter-workflow-"));
  try {
    const scopes = await verifyLocalAndDisabled(root);
    const remote = await verifyRemoteCollaboration(root);
    process.stdout.write(`${JSON.stringify({
      ok: true,
      architecture: process.arch,
      node: process.version,
      platform: process.platform,
      remote,
      scopes,
    })}\n`);
  } finally {
    rmSync(root, {force: true, recursive: true});
  }
}

await main();
