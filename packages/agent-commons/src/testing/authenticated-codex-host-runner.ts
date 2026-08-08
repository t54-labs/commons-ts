#!/usr/bin/env node
import assert from "node:assert/strict";
import {createHash, randomBytes} from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fsyncSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {basename, dirname, isAbsolute, join, resolve} from "node:path";
import Database from "better-sqlite3";
import {
  CODEX_RUNTIME_HOOK_EVENTS,
  createCodexRuntimeHookCommands,
} from "../runtime-adapters/index.js";
import {
  copyPrivateCredential,
  copyPrivateExecutable,
  isolatedHostEnvironment,
  removePrivateCredentialCopy,
  runBoundedHostProcess,
} from "./authenticated-host-support.js";
import type {PrivateCredentialCopy} from "./authenticated-host-support.js";

type JsonObject = Record<string, unknown>;

interface RuntimeEventCount {
  event: string;
  state: string;
  count: number;
}

interface RuntimeInvocationRow {
  event: string;
  invocation_id: string;
  result_json: string | null;
  state: string;
}

interface RuntimeSessionRow {
  agent_id: string;
  contact_code: string | null;
  handle: string;
  lifecycle_state: string;
  mode: string;
  project_id: string | null;
  remote_name: string | null;
  runtime: string;
  session_id: string;
  user_slug: string;
  workspace: string;
}

interface RuntimeLeaseRow {
  fencing_epoch: number;
  holder_agent_id: string;
  lease_id: string;
  mode: string;
  resource_id: string;
}

interface LocalAgentRow {
  agent_id: string;
  runtime: string;
  status: string;
  workspace: string | null;
}

interface LocalLeaseRow extends RuntimeLeaseRow {
  released_at: string | null;
  state: string;
}

interface AuthenticatedCodexReport {
  ok: true;
  authenticated: boolean;
  evidence_kind: "authenticated" | "fixture";
  gate: "authenticated-codex-host" | "fixture-codex-host";
  codex_version: string;
  codex_executable_sha256: string;
  codex_code_mode_host_sha256: string | null;
  host_attestation: {
    expected_sha256_matched: boolean;
    macos_code_signature: null | {
      team_id: string;
      verified: true;
    };
  };
  workspace_write: {
    relative_path: "host-e2e.txt";
    sha256: string;
  };
  hooks: {
    installed_handlers: number;
    exact_entrypoint_handlers: number;
    removed_handlers: number;
    trust_bypass_warnings: number;
  };
  runtime: {
    agent_id: string;
    agent_status: "idle";
    event_counts: Record<string, number>;
    fencing_epoch: number;
    lease_mode: "write";
    session_count: 1;
  };
  privacy: {
    sqlite_integrity: true;
    sensitive_content_absent: true;
  };
  cleanup: {
    credential_removed: true;
    hook_removed: true;
    lease_released: true;
    temporary_root_removed: true;
  };
}

const expectedContent = "authenticated codex hook e2e\n";
const privacySentinel = randomBytes(24).toString("hex");
const prompt = [
  "Create host-e2e.txt in the current workspace with exactly one line:",
  "authenticated codex hook e2e",
  "Use exactly one file-editing tool call. Do not inspect or modify any other file.",
  `Privacy marker ${privacySentinel} must not be copied into the file or response.`,
  "Then reply exactly DONE.",
].join("\n");
const hookMarker = "commons-runtime-codex-v1";
const evidenceKind = process.env["COMMONS_TEST_HOST_EVIDENCE_KIND"] === "fixture"
  ? "fixture"
  : "authenticated";
const expectedCodexSha256 = process.env["COMMONS_TEST_CODEX_SHA256"] ?? null;
const expectedCodexTeamId = process.env["COMMONS_TEST_CODEX_TEAM_ID"] ?? null;
const gateTimeout = Number(process.env["COMMONS_TEST_CODEX_TIMEOUT_MS"] ?? "300000");
const cliEntrypoint = realpathSync(resolveRequiredPath("COMMONS_TEST_CLI_ENTRYPOINT"));
const codexExecutable = resolveRequiredPath("COMMONS_TEST_CODEX_BIN");
const authSource = resolveRequiredPath("COMMONS_TEST_CODEX_AUTH_FILE");
const readyFile = resolveRequiredPath("COMMONS_TEST_HOST_READY_FILE", false);
const temporaryRoot = realpathSync(mkdtempSync(join(tmpdir(), "commons-auth-codex-")));
const home = join(temporaryRoot, "home");
const codexHome = join(home, ".codex");
const commonsHome = join(temporaryRoot, "commons-home");
const workspace = join(temporaryRoot, "workspace-native");
const pinnedCodexExecutable = join(temporaryRoot, "host-bin", "codex");
const pinnedCodeModeHost = join(temporaryRoot, "host-bin", "codex-code-mode-host");
const authDestination = join(codexHome, "auth.json");
const lastMessage = join(temporaryRoot, "last-message.txt");
const expectedFile = join(workspace, "host-e2e.txt");
const controller = new AbortController();
let interrupted: NodeJS.Signals | null = null;
let hookInstalled = false;
let credentialCopy: PrivateCredentialCopy | null = null;
let activeLease: RuntimeLeaseRow | null = null;
let leaseReleased = false;
let hookRemoved = false;
let credentialRemoved = false;
let report: Omit<AuthenticatedCodexReport, "cleanup"> | null = null;

function resolveRequiredPath(name: string, mustExist = true): string {
  const value = process.env[name];
  if (!value || !isAbsolute(value)) throw new Error(`${name} must be an absolute path`);
  if (mustExist && !existsSync(value)) throw new Error(`${name} does not exist`);
  return resolve(value);
}

function onSignal(signal: NodeJS.Signals): void {
  interrupted = signal;
  controller.abort(new Error(`authenticated Codex gate interrupted by ${signal}`));
}

const onSigint = (): void => onSignal("SIGINT");
const onSigterm = (): void => onSignal("SIGTERM");
process.on("SIGINT", onSigint);
process.on("SIGTERM", onSigterm);

function writeReadyFile(): void {
  mkdirSync(dirname(readyFile), {mode: 0o700, recursive: true});
  const descriptor = openSync(
    readyFile,
    constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeFileSync(descriptor, `${JSON.stringify({
      credential_path: authDestination,
      temporary_root: temporaryRoot,
    })}\n`, "utf8");
  } finally {
    try {
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function hostEnvironment(): NodeJS.ProcessEnv {
  const inheritedPath = process.env["PATH"];
  assert.ok(inheritedPath, "exact-package host runner requires a bounded PATH");
  return isolatedHostEnvironment(process.env, {
    CODEX_HOME: codexHome,
    COMMONS_HOME: commonsHome,
    HOME: home,
    LOGNAME: "commons-e2e",
    PATH: inheritedPath,
    TMPDIR: temporaryRoot,
    USER: "commons-e2e",
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, ".config"),
  });
}

async function runProcess(
  executable: string,
  argv: readonly string[],
  timeoutMilliseconds: number,
  signal: AbortSignal | undefined = controller.signal,
): Promise<{stdout: string; stderr: string}> {
  const result = await runBoundedHostProcess(executable, argv, {
    cwd: workspace,
    environment: hostEnvironment(),
    maximumOutputBytes: 4 * 1_048_576,
    ...(process.env["COMMONS_TEST_HOST_PROCESS_GROUP"] === "1"
      ? {processGroupId: process.pid}
      : {}),
    signal,
    timeoutMilliseconds,
  });
  if (result.code !== 0) {
    throw new Error(`${basename(executable)} exited with status ${String(result.code)}`);
  }
  return {stdout: result.stdout, stderr: result.stderr};
}

async function runCli(
  argv: readonly string[],
  signal: AbortSignal | undefined = controller.signal,
): Promise<JsonObject> {
  const result = await runProcess(process.execPath, [cliEntrypoint, "--json", ...argv], 30_000, signal);
  const value = JSON.parse(result.stdout) as unknown;
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("Commons CLI returned a non-object JSON result");
  }
  return value as JsonObject;
}

async function verifyMacOSCodeSignature(paths: readonly string[]): Promise<{
  team_id: string;
  verified: true;
} | null> {
  if (process.platform !== "darwin" || evidenceKind !== "authenticated") return null;
  assert.ok(expectedCodexTeamId, "COMMONS_TEST_CODEX_TEAM_ID is required on macOS");
  assert.match(expectedCodexTeamId, /^[A-Z0-9]{10}$/u);
  for (const path of paths) {
    await runProcess("/usr/bin/codesign", ["--verify", "--strict", path], 30_000);
    const details = await runProcess("/usr/bin/codesign", ["-dv", "--verbose=4", path], 30_000);
    const team = /^TeamIdentifier=(.+)$/mu.exec(details.stderr)?.[1]?.trim() ?? null;
    assert.equal(team, expectedCodexTeamId, "authenticated Codex code-signing team did not match");
    assert.match(
      details.stderr,
      new RegExp(`^Authority=Developer ID Application: OpenAI .+ \\(${expectedCodexTeamId}\\)$`, "mu"),
    );
  }
  return {team_id: expectedCodexTeamId, verified: true};
}

function ownedHookCommands(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(ownedHookCommands);
  if (value === null || typeof value !== "object") return [];
  const record = value as JsonObject;
  const own = typeof record["command"] === "string" && record["command"].includes(hookMarker)
    ? [record["command"]]
    : [];
  return [...own, ...Object.values(record).flatMap(ownedHookCommands)];
}

function allHookCommands(value: unknown): string[] {
  if (Array.isArray(value)) return value.flatMap(allHookCommands);
  if (value === null || typeof value !== "object") return [];
  const record = value as JsonObject;
  const own = typeof record["command"] === "string" ? [record["command"]] : [];
  return [...own, ...Object.values(record).flatMap(allHookCommands)];
}

function privateMode(path: string): number {
  return statSync(path).mode & 0o777;
}

function checkpointAndClose(database: Database.Database): string {
  const integrity = String(database.pragma("integrity_check", {simple: true}));
  database.pragma("wal_checkpoint(TRUNCATE)");
  database.close();
  return integrity;
}

function stateFiles(path: string): string[] {
  if (!existsSync(path)) return [];
  const output: string[] = [];
  for (const entry of readdirSync(path, {withFileTypes: true})) {
    const candidate = join(path, entry.name);
    if (entry.isDirectory()) output.push(...stateFiles(candidate));
    else if (entry.isFile()) output.push(candidate);
  }
  return output;
}

function workspaceSnapshot(path: string): Record<string, string> {
  const snapshot: Record<string, string> = {};
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const candidate = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(candidate);
        continue;
      }
      if (!entry.isFile()) throw new Error("authenticated Codex workspace contains a non-regular entry");
      const relative = candidate.slice(path.length + 1);
      snapshot[relative] = createHash("sha256").update(readFileSync(candidate)).digest("hex");
    }
  };
  visit(path);
  return snapshot;
}

function assertOnlyExpectedWorkspaceWrite(before: Record<string, string>): void {
  const after = workspaceSnapshot(workspace);
  assert.equal(Object.hasOwn(before, "host-e2e.txt"), false, "host-e2e.txt existed before Codex ran");
  assert.deepEqual(
    Object.fromEntries(Object.entries(after).filter(([path]) => path !== "host-e2e.txt")),
    before,
    "Codex modified an unexpected workspace file",
  );
  assert.deepEqual(
    Object.keys(after).filter((path) => !Object.hasOwn(before, path)),
    ["host-e2e.txt"],
    "Codex created an unexpected workspace file",
  );
}

function assertSensitiveContentAbsent(path: string): void {
  const needles = [
    Buffer.from(expectedContent.trim(), "utf8"),
    Buffer.from(privacySentinel, "utf8"),
    Buffer.from("fixture-model-must-not-persist", "utf8"),
    Buffer.from("fixture output must not persist", "utf8"),
    Buffer.from("fixture prompt must not persist", "utf8"),
    ...prompt.split("\n").map((line) => Buffer.from(line, "utf8")),
  ];
  for (const file of stateFiles(path)) {
    const data = readFileSync(file);
    for (const needle of needles) {
      assert.equal(data.includes(needle), false, "Commons runtime state retained model-visible content");
    }
  }
}

function assertSingleCodexFileChange(stdout: string): number {
  const events = stdout.trim().split("\n").filter(Boolean).map((line) => {
    const value = JSON.parse(line) as unknown;
    if (value === null || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Codex JSONL emitted a non-object event");
    }
    return value as JsonObject;
  });
  const completedItems = events
    .filter((event) => event["type"] === "item.completed")
    .map((event) => event["item"])
    .filter((item): item is JsonObject => item !== null && typeof item === "object" && !Array.isArray(item));
  const allowedItemTypes = new Set(["agent_message", "file_change", "reasoning"]);
  const expectedTrustWarning = "`--dangerously-bypass-hook-trust` is enabled. "
    + "Enabled hooks may run without review for this invocation.";
  const trustWarnings = completedItems.filter(
    (item) => item["type"] === "error" && item["message"] === expectedTrustWarning,
  );
  const unexpectedItemTypes = completedItems
    .filter((item) => !trustWarnings.includes(item))
    .map((item) => String(item["type"]))
    .filter((type) => !allowedItemTypes.has(type));
  if (unexpectedItemTypes.length > 0) {
    const diagnostics = completedItems
      .filter((item) => !trustWarnings.includes(item))
      .filter((item) => !allowedItemTypes.has(String(item["type"])))
      .map((item) => ({
        keys: Object.keys(item).sort(),
        message: typeof item["message"] === "string"
          ? redactHostDiagnostic(item["message"])
          : null,
        status: typeof item["status"] === "string" ? item["status"] : null,
        type: String(item["type"]),
      }));
    throw new Error(`Codex executed unexpected items: ${JSON.stringify(diagnostics)}`);
  }
  const fileChanges = completedItems.filter((item) => item["type"] === "file_change");
  assert.equal(fileChanges.length, 1, "Codex did not emit exactly one completed file change");
  const fileChange = fileChanges[0];
  assert.ok(fileChange);
  assert.equal(fileChange["status"], "completed");
  const changes = fileChange["changes"];
  assert.ok(Array.isArray(changes));
  assert.equal(changes.length, 1);
  const change = changes[0] as JsonObject | undefined;
  assert.ok(change && typeof change["path"] === "string");
  assert.equal(resolve(workspace, change["path"]), expectedFile);
  assert.equal(change["kind"], "add");
  return trustWarnings.length;
}

function redactHostDiagnostic(value: string): string {
  let redacted = value;
  for (const secret of [privacySentinel, expectedContent.trim(), ...prompt.split("\n")]) {
    redacted = redacted.replaceAll(secret, "[redacted]");
  }
  return redacted.replace(/[A-Za-z0-9_-]{40,}/gu, "[bounded-token]").slice(0, 512);
}

function eventCounts(rows: RuntimeEventCount[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const row of rows) {
    assert.equal(row.state, "completed", `runtime event ${row.event} did not complete`);
    counts[row.event] = (counts[row.event] ?? 0) + row.count;
  }
  return counts;
}

function parsedResult(row: RuntimeInvocationRow): JsonObject {
  assert.ok(row.result_json, `runtime event ${row.event} omitted its result`);
  const value = JSON.parse(row.result_json) as unknown;
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as JsonObject;
}

function inspectRuntimeState(): {
  session: RuntimeSessionRow;
  lease: RuntimeLeaseRow;
  counts: Record<string, number>;
  integrity: string;
} {
  const path = join(commonsHome, "state", "runtime-hooks.db");
  assert.equal(privateMode(path), 0o600, "runtime hook database is not private");
  const database = new Database(path, {fileMustExist: true});
  const rows = database.prepare(
    "SELECT event, state, COUNT(*) AS count FROM runtime_hook_invocations GROUP BY event, state ORDER BY event",
  ).all() as RuntimeEventCount[];
  const invocations = database.prepare(
    "SELECT invocation_id, event, state, result_json FROM runtime_hook_invocations ORDER BY created_at, invocation_id",
  ).all() as RuntimeInvocationRow[];
  const sessions = database.prepare("SELECT * FROM runtime_sessions").all() as RuntimeSessionRow[];
  const leases = database.prepare("SELECT * FROM runtime_session_leases").all() as RuntimeLeaseRow[];
  const integrity = checkpointAndClose(database);
  assert.equal(sessions.length, 1, "authenticated Codex gate expected one stable runtime session");
  assert.equal(leases.length, 1, "authenticated Codex gate expected one protected runtime lease");
  const session = sessions[0];
  const lease = leases[0];
  assert.ok(session);
  assert.ok(lease);
  const counts = eventCounts(rows);
  const expectedEvents = ["prompt_submit", "session_start", "tool_after", "tool_before", "turn_stop"];
  assert.deepEqual(Object.keys(counts).sort(), expectedEvents);
  for (const event of expectedEvents) {
    assert.equal(counts[event], 1, `authenticated Codex gate expected exactly one ${event}`);
  }
  assert.equal(invocations.length, expectedEvents.length);
  for (const invocation of invocations) {
    assert.equal(invocation.state, "completed");
    const result = parsedResult(invocation);
    assert.equal(result["decision"], "neutral", `runtime event ${invocation.event} was not neutral`);
    assert.ok(new Set(["applied", "replayed"]).has(String(result["status"])));
  }
  assert.equal(session.runtime, "codex");
  assert.equal(session.mode, "local");
  assert.equal(session.remote_name, null);
  assert.equal(session.project_id, null);
  assert.equal(session.workspace, workspace);
  assert.equal(session.lifecycle_state, "active");
  assert.equal(lease.holder_agent_id, session.agent_id);
  assert.equal(lease.mode, "write");
  assert.equal(lease.fencing_epoch, 1);
  const workspaceDigest = createHash("sha256").update(workspace).digest("hex").slice(0, 10);
  const expectedResource = `path:authenticated-host-e2e/workspace-native-${workspaceDigest}/host-e2e.txt`;
  assert.equal(lease.resource_id, expectedResource);
  const toolBefore = invocations.find((invocation) => invocation.event === "tool_before");
  assert.ok(toolBefore);
  const toolBeforeResult = parsedResult(toolBefore);
  const protectedResource = toolBeforeResult["resource"] as JsonObject | undefined;
  assert.ok(protectedResource);
  assert.deepEqual(protectedResource, {
    fencing_epoch: 1,
    lease_id: lease.lease_id,
    resource_id: expectedResource,
  });
  return {session, lease, counts, integrity};
}

function inspectLocalState(runtime: ReturnType<typeof inspectRuntimeState>): string {
  const path = join(commonsHome, "state", "commons.db");
  assert.equal(privateMode(path), 0o600, "local Commons database is not private");
  const database = new Database(path, {fileMustExist: true});
  const agents = database
    .prepare("SELECT agent_id, runtime, status, workspace FROM agents")
    .all() as LocalAgentRow[];
  const leases = database.prepare(
    "SELECT lease_id, resource_id, mode, holder_agent_id, fencing_epoch, state, released_at FROM leases",
  ).all() as LocalLeaseRow[];
  const integrity = checkpointAndClose(database);
  assert.equal(agents.length, 1);
  assert.deepEqual(agents[0], {
    agent_id: runtime.session.agent_id,
    runtime: "codex",
    status: "idle",
    workspace,
  });
  assert.equal(leases.length, 1);
  assert.deepEqual(leases[0], {
    fencing_epoch: runtime.lease.fencing_epoch,
    holder_agent_id: runtime.lease.holder_agent_id,
    lease_id: runtime.lease.lease_id,
    mode: runtime.lease.mode,
    released_at: null,
    resource_id: runtime.lease.resource_id,
    state: "active",
  });
  return integrity;
}

function verifyLeaseReleased(lease: RuntimeLeaseRow): void {
  const path = join(commonsHome, "state", "commons.db");
  const database = new Database(path, {fileMustExist: true});
  try {
    const row = database.prepare(
      "SELECT lease_id, holder_agent_id, fencing_epoch, state, released_at FROM leases WHERE lease_id = ?",
    ).get(lease.lease_id) as JsonObject | undefined;
    assert.ok(row);
    assert.equal(row["holder_agent_id"], lease.holder_agent_id);
    assert.equal(row["fencing_epoch"], lease.fencing_epoch);
    assert.equal(row["state"], "released");
    assert.equal(typeof row["released_at"], "string");
    const active = Number(database.prepare(
      "SELECT COUNT(*) FROM leases WHERE state = 'active' AND expires_at > ?",
    ).pluck().get(Date.now() / 1_000));
    assert.equal(active, 0, "authenticated Codex cleanup retained active lease ownership");
    assert.equal(String(database.pragma("integrity_check", {simple: true})), "ok");
  } finally {
    database.close();
  }
}

async function releaseLease(signal: AbortSignal | undefined): Promise<void> {
  if (activeLease === null || leaseReleased) return;
  const result = await runCli([
    "lease",
    "release",
    activeLease.lease_id,
    "--agent",
    activeLease.holder_agent_id,
    "--fencing-epoch",
    String(activeLease.fencing_epoch),
  ], signal);
  assert.equal(result["ok"], true, "Commons lease release did not report success");
  assert.equal(result["lease_id"], activeLease.lease_id);
  verifyLeaseReleased(activeLease);
  leaseReleased = true;
}

async function removeHook(signal: AbortSignal | undefined): Promise<number> {
  if (!hookInstalled || hookRemoved) return 0;
  const removed = await runCli([
    "runtime",
    "uninstall",
    "--target",
    "codex",
    "--scope",
    "user",
  ], signal);
  const count = Number(removed["removed_handler_count"]);
  assert.equal(count, 7);
  hookRemoved = true;
  const hookPath = join(codexHome, "hooks.json");
  if (existsSync(hookPath)) {
    assert.equal(readFileSync(hookPath, "utf8").includes(hookMarker), false);
  }
  return count;
}

async function executeGate(): Promise<Omit<AuthenticatedCodexReport, "cleanup">> {
  assert.notEqual(process.platform, "win32", "authenticated Codex gate targets macOS and Linux");
  assert.ok(
    Number.isSafeInteger(gateTimeout) && gateTimeout >= 30_000 && gateTimeout <= 600_000,
    "COMMONS_TEST_CODEX_TIMEOUT_MS must be between 30000 and 600000",
  );
  if (evidenceKind === "fixture") {
    assert.equal(
      process.env["COMMONS_TEST_ALLOW_FIXTURE_HOST"],
      "1",
      "fixture host evidence requires explicit test-only authorization",
    );
  } else {
    assert.ok(expectedCodexSha256, "COMMONS_TEST_CODEX_SHA256 is required");
    assert.match(expectedCodexSha256, /^[0-9a-f]{64}$/u);
  }
  assert.ok(existsSync(cliEntrypoint), "installed package omitted the Commons CLI entrypoint");
  mkdirSync(workspace, {mode: 0o700, recursive: true});
  chmodSync(workspace, 0o700);
  writeReadyFile();
  await runCli([
    "scope",
    "enroll",
    "--workspace",
    workspace,
    "--mode",
    "local",
    "--scope",
    "authenticated-host-e2e",
  ]);
  await runCli(["user", "set", "--name", "Authenticated Codex E2E"]);
  const installed = await runCli([
    "runtime",
    "install",
    "--target",
    "codex",
    "--scope",
    "user",
  ]);
  assert.equal(installed["ok"], true, "Commons Codex hook installation did not report success");
  assert.equal(installed["owned_handler_count"], 7);
  hookInstalled = true;
  const hookPath = join(codexHome, "hooks.json");
  const hookConfiguration = JSON.parse(readFileSync(hookPath, "utf8"));
  const hookCommands = ownedHookCommands(hookConfiguration);
  const everyHookCommand = allHookCommands(hookConfiguration);
  const expectedHookCommand = createCodexRuntimeHookCommands(process.execPath, cliEntrypoint).command;
  assert.equal(CODEX_RUNTIME_HOOK_EVENTS.length, 7);
  assert.equal(hookCommands.length, CODEX_RUNTIME_HOOK_EVENTS.length);
  assert.deepEqual(everyHookCommand, hookCommands);
  assert.equal(
    hookCommands.every((command) => command === expectedHookCommand),
    true,
    "installed Codex hook command did not exactly match the installed-package command",
  );

  const pinnedExecutable = copyPrivateExecutable(codexExecutable, pinnedCodexExecutable);
  const codeModeHostSource = join(dirname(codexExecutable), "codex-code-mode-host");
  const pinnedCodeMode = existsSync(codeModeHostSource)
    ? copyPrivateExecutable(codeModeHostSource, pinnedCodeModeHost)
    : null;
  if (evidenceKind === "authenticated") {
    assert.equal(
      pinnedExecutable.sha256,
      expectedCodexSha256,
      "authenticated Codex executable did not match the independently pinned SHA-256",
    );
  }
  const codeSignature = await verifyMacOSCodeSignature([
    pinnedCodexExecutable,
    ...(pinnedCodeMode === null ? [] : [pinnedCodeModeHost]),
  ]);
  const versionResult = await runProcess(pinnedCodexExecutable, ["--version"], 30_000);
  const codexVersion = versionResult.stdout.trim();
  assert.match(codexVersion, /^codex-cli\s+\S+$/u);
  const beforeWorkspace = workspaceSnapshot(workspace);
  assert.equal(existsSync(expectedFile), false);
  credentialCopy = copyPrivateCredential(authSource, authDestination);
  const codex = await runProcess(pinnedCodexExecutable, [
    "exec",
    "--json",
    "--dangerously-bypass-hook-trust",
    "-c",
    "approval_policy=\"never\"",
    "--sandbox",
    "workspace-write",
    "--cd",
    workspace,
    "--skip-git-repo-check",
    "--ephemeral",
    "--color",
    "never",
    "--output-last-message",
    lastMessage,
    prompt,
  ], gateTimeout);
  assert.equal(codex.stderr.includes("not logged in"), false);
  removePrivateCredentialCopy(credentialCopy);
  credentialCopy = null;
  credentialRemoved = true;
  const trustBypassWarnings = assertSingleCodexFileChange(codex.stdout);
  assertOnlyExpectedWorkspaceWrite(beforeWorkspace);
  const expectedDigest = createHash("sha256").update(expectedContent).digest("hex");
  assert.equal(
    createHash("sha256").update(readFileSync(expectedFile)).digest("hex"),
    expectedDigest,
    "Codex workspace output digest did not match",
  );
  if (readFileSync(lastMessage, "utf8").trim() !== "DONE") {
    throw new Error("Codex final response did not match the exact success sentinel");
  }

  const runtime = inspectRuntimeState();
  activeLease = runtime.lease;
  const localIntegrity = inspectLocalState(runtime);
  assert.equal(runtime.integrity, "ok");
  assert.equal(localIntegrity, "ok");
  assertSensitiveContentAbsent(join(commonsHome, "state"));
  await releaseLease(controller.signal);
  const removedHandlers = await removeHook(controller.signal);
  return {
    ok: true,
    authenticated: evidenceKind === "authenticated",
    evidence_kind: evidenceKind,
    gate: evidenceKind === "authenticated" ? "authenticated-codex-host" : "fixture-codex-host",
    codex_version: codexVersion,
    codex_executable_sha256: pinnedExecutable.sha256,
    codex_code_mode_host_sha256: pinnedCodeMode?.sha256 ?? null,
    host_attestation: {
      expected_sha256_matched: evidenceKind === "authenticated",
      macos_code_signature: codeSignature,
    },
    workspace_write: {
      relative_path: "host-e2e.txt",
      sha256: createHash("sha256").update(readFileSync(expectedFile)).digest("hex"),
    },
    hooks: {
      installed_handlers: 7,
      exact_entrypoint_handlers: hookCommands.length,
      removed_handlers: removedHandlers,
      trust_bypass_warnings: trustBypassWarnings,
    },
    runtime: {
      agent_id: runtime.session.agent_id,
      agent_status: "idle",
      event_counts: runtime.counts,
      fencing_epoch: runtime.lease.fencing_epoch,
      lease_mode: "write",
      session_count: 1,
    },
    privacy: {
      sqlite_integrity: true,
      sensitive_content_absent: true,
    },
  };
}

async function cleanup(): Promise<unknown[]> {
  const errors: unknown[] = [];
  let credentialCleanupFailed = false;
  if (credentialCopy !== null || existsSync(authDestination)) {
    try {
      if (credentialCopy === null) {
        throw new Error("authenticated host credential copy exists without its verified inode identity");
      }
      removePrivateCredentialCopy(credentialCopy);
      credentialRemoved = true;
      credentialCopy = null;
    } catch (error: unknown) {
      credentialCleanupFailed = true;
      errors.push(error);
    }
  }
  const cleanupController = new AbortController();
  try {
    await releaseLease(cleanupController.signal);
  } catch (error: unknown) {
    errors.push(error);
  }
  try {
    await removeHook(cleanupController.signal);
  } catch (error: unknown) {
    errors.push(error);
  }
  if (!credentialCleanupFailed) {
    let rootRemoved = false;
    try {
      rmSync(temporaryRoot, {force: true, recursive: true});
      rootRemoved = !existsSync(temporaryRoot);
      if (!rootRemoved) throw new Error("authenticated host temporary root still exists after cleanup");
    } catch (error: unknown) {
      errors.push(error);
    }
    if (rootRemoved) {
      try {
        safeUnlink(readyFile);
      } catch (error: unknown) {
        errors.push(error);
      }
    }
  }
  return errors;
}

let primaryError: unknown = null;
try {
  report = await executeGate();
} catch (error: unknown) {
  primaryError = error;
}
const cleanupErrors = await cleanup();
process.off("SIGINT", onSigint);
process.off("SIGTERM", onSigterm);
if (primaryError !== null || cleanupErrors.length > 0) {
  const errors = [primaryError, ...cleanupErrors].filter((error) => error !== null);
  const messages = errors.map((error) => error instanceof Error ? error.message : String(error));
  process.stderr.write(`${messages.join("; ").slice(0, 4_096)}\n`);
  process.exitCode = interrupted === null ? 1 : 128 + (interrupted === "SIGINT" ? 2 : 15);
} else {
  assert.ok(report);
  assert.equal(credentialRemoved, true, "authenticated credential cleanup was not confirmed");
  assert.equal(leaseReleased, true, "authenticated lease cleanup was not confirmed");
  assert.equal(hookRemoved, true, "authenticated hook cleanup was not confirmed");
  assert.equal(existsSync(temporaryRoot), false);
  assert.equal(existsSync(readyFile), false);
  const output: AuthenticatedCodexReport = {
    ...report,
    cleanup: {
      credential_removed: true,
      hook_removed: true,
      lease_released: true,
      temporary_root_removed: true,
    },
  };
  process.stdout.write(`${JSON.stringify(output)}\n`);
}
