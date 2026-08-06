import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import type {CommonsPaths, IdentityProfileStore} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {
  canonicalLocalResourceId,
  makeCommonsId,
  posixShellJoin,
  prettyJson,
  qualifyName,
  utcTimestamp,
} from "../core/index.js";
import type {LocalCoordinator} from "../local/index.js";

const RUNTIME_SMOKE_SCENARIO = "skill-handshake";
const RUNTIME_RUN_ID = /^runtime_[0-9a-f]{16}$/u;
const MAX_MANIFEST_BYTES = 1_048_576;

export interface RuntimeSmokeAgent {
  role: "agent_a" | "agent_b";
  runtime: string;
  name: string;
}

export interface RuntimeSmokeManifest {
  run_id: string;
  scenario: typeof RUNTIME_SMOKE_SCENARIO;
  project_dir: string;
  resource_id: string;
  agents: [RuntimeSmokeAgent, RuntimeSmokeAgent];
  prompt_paths: {agent_a: string; agent_b: string};
  created_at: string;
}

export interface RuntimeSmokePrepareOptions {
  agents?: string;
  scenario?: string;
  projectDir?: string;
}

export interface RuntimeSmokeDependencies {
  paths: CommonsPaths;
  identity: IdentityProfileStore;
  coordinator: LocalCoordinator;
  cwd: string;
  now?: () => Date;
  makeRunId?: () => string;
  processId?: number;
}

export interface RuntimeSmokeVerification {
  ok: boolean;
  run_id: string;
  scenario: string;
  resource_id: string;
  checks: {
    agent_a_registered: boolean;
    agent_b_registered: boolean;
    plan_published: boolean;
    message_exchange: boolean;
    lease_recorded: boolean;
    lease_denial_recorded: boolean;
    board_status_exists: boolean;
  };
  counts: {
    agents: number;
    plans: number;
    messages: number;
    leases: number;
    denials: number;
  };
  manifest: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String((error as {code?: unknown}).code ?? "")
    : null;
}

function runtimeError(message: string, code: string, details?: Record<string, unknown>): CommonsError {
  return new CommonsError(message, {
    code,
    ...(details === undefined ? {} : {details}),
  });
}

function unknownRuntimeRun(runId: string): CommonsError {
  return new CommonsError(`unknown runtime smoke run: ${runId}`);
}

function privateDirectory(path: string): void {
  if (existsSync(path)) {
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink()) {
      throw runtimeError("runtime smoke directory must not be a symlink", "runtime_smoke_path_symlink", {
        path,
      });
    }
    if (!metadata.isDirectory()) {
      throw runtimeError("runtime smoke path must be a directory", "runtime_smoke_path_invalid", {
        path,
      });
    }
  } else {
    mkdirSync(path, {mode: 0o700, recursive: false});
  }
  chmodSync(path, 0o700);
}

export function assertRuntimeSmokePathSafe(paths: CommonsPaths): void {
  if (!existsSync(paths.runtimeTests)) return;
  const metadata = lstatSync(paths.runtimeTests);
  if (metadata.isSymbolicLink()) {
    throw runtimeError("runtime smoke directory must not be a symlink", "runtime_smoke_path_symlink", {
      path: paths.runtimeTests,
    });
  }
  if (!metadata.isDirectory()) {
    throw runtimeError("runtime smoke path must be a directory", "runtime_smoke_path_invalid", {
      path: paths.runtimeTests,
    });
  }
}

function ensureRuntimeRoot(paths: CommonsPaths): void {
  assertRuntimeSmokePathSafe(paths);
  mkdirSync(paths.home, {mode: 0o700, recursive: true});
  privateDirectory(paths.runtimeTests);
}

function atomicPrivateWrite(path: string, content: string, processId: number): void {
  const temporary = join(dirname(path), `.${basename(path)}.${processId}.tmp`);
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, content, "utf8");
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    if (existsSync(path)) {
      throw runtimeError("runtime smoke output already exists", "runtime_smoke_output_exists", {
        path,
      });
    }
    renameSync(temporary, path);
    chmodSync(path, 0o600);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporary, {force: true});
  }
}

function canonicalProject(path: string): string {
  const absolute = resolve(path);
  try {
    return realpathSync.native(absolute);
  } catch (error: unknown) {
    if (nodeErrorCode(error) !== "ENOENT") throw error;
    return absolute;
  }
}

function runtimeValues(agents: string): [string, string] {
  const values = agents
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  while (values.length < 2) values.push("custom");
  return [values[0] ?? "custom", values[1] ?? "custom"];
}

function command(...argv: string[]): string {
  return posixShellJoin(argv);
}

function runtimePrompt(
  role: "a" | "b",
  manifest: Omit<RuntimeSmokeManifest, "prompt_paths" | "created_at">,
): string {
  const [self, peer] =
    role === "a" ? manifest.agents : [manifest.agents[1], manifest.agents[0]];
  if (role === "a") {
    return `You are Agent A in Commons runtime smoke run ${manifest.run_id}.

Use the Commons skill. Do not assume MCP is available.

Goal: prove that another local Agent can discover your plan, see your resource lease, and coordinate through Commons without the human relaying messages.

Run these steps from this workspace:

\`\`\`bash
${command("commons", "doctor", "--project-dir", manifest.project_dir, "--json")}
${command("commons", "agent", "register", "--runtime", self.runtime, "--workspace", manifest.project_dir, "--name", self.name, "--task", `Runtime smoke ${manifest.run_id}`)}
\`\`\`

Save your \`agent_id\` and \`task_id\`, then:

\`\`\`bash
${command("commons", "plan", "publish", "--task", "<task_id>", "--agent", "<agent_id>", "--summary", `Runtime smoke ${manifest.run_id}: Agent A will hold ${manifest.resource_id} briefly and wait for Agent B.`)}
${command("commons", "lease", "acquire", manifest.resource_id, "--mode", "write", "--ttl", "10m", "--agent", "<agent_id>", "--reason", `Runtime smoke ${manifest.run_id}: Agent A fixture hold`)}
${command("commons", "msg", "broadcast", `Runtime smoke ${manifest.run_id}: Agent A holds ${manifest.resource_id}; Agent B should request coordination through Commons.`, "--sender", "<agent_id>", "--task", "<task_id>")}
${command("commons", "inbox", "--agent", "<agent_id>")}
\`\`\`

Wait for the Agent named \`${peer.name}\`. If Agent B asks for handoff, reply with the lease id and release the lease when done:

\`\`\`bash
${command("commons", "msg", "reply", "<message_id>", `Runtime smoke ${manifest.run_id}: I will release ${manifest.resource_id} after your denial is visible.`, "--sender", "<agent_id>")}
${command("commons", "lease", "release", "<lease_id>", "--agent", "<agent_id>", "--fencing-epoch", "<fencing_epoch>")}
\`\`\`
`;
  }
  return `You are Agent B in Commons runtime smoke run ${manifest.run_id}.

Use the Commons skill. Do not assume MCP is available.

Goal: discover Agent A through Commons, observe the planned shared resource, hit a safe lease denial, and coordinate by message instead of asking the human to relay context.

Run these steps from this workspace:

\`\`\`bash
${command("commons", "doctor", "--project-dir", manifest.project_dir, "--json")}
${command("commons", "agent", "register", "--runtime", self.runtime, "--workspace", manifest.project_dir, "--name", self.name, "--task", `Runtime smoke ${manifest.run_id} Agent B`)}
${command("commons", "agent", "list")}
${command("commons", "inbox")}
\`\`\`

Find the Agent named \`${peer.name}\`, save your \`agent_id\` and \`task_id\`, then:

\`\`\`bash
${command("commons", "plan", "publish", "--task", "<task_id>", "--agent", "<agent_id>", "--summary", `Runtime smoke ${manifest.run_id}: Agent B will coordinate for ${manifest.resource_id}.`)}
${command("commons", "lease", "acquire", manifest.resource_id, "--mode", "exclusive", "--ttl", "5m", "--agent", "<agent_id>", "--reason", `Runtime smoke ${manifest.run_id}: intentional conflict`)}
\`\`\`

The lease acquire should be denied. Do not bypass it. Send Agent A a message:

\`\`\`bash
${command("commons", "msg", "send", "@<agent_a_id>", `Runtime smoke ${manifest.run_id}: I saw your ${manifest.resource_id} lease denial. Please release it when ready.`, "--sender", "<agent_id>", "--task", "<task_id>")}
${command("commons", "context", "publish", "--task", "<task_id>", "--agent", "<agent_id>", "--summary", `Runtime smoke ${manifest.run_id}: Agent B observed Commons denial and did not run the conflicting action.`)}
\`\`\`
`;
}

function runtimeAgent(value: unknown, role: RuntimeSmokeAgent["role"]): RuntimeSmokeAgent | null {
  if (
    !isRecord(value) ||
    value["role"] !== role ||
    typeof value["runtime"] !== "string" ||
    typeof value["name"] !== "string" ||
    !value["runtime"].trim() ||
    !value["name"].trim()
  ) {
    return null;
  }
  return {role, runtime: value["runtime"], name: value["name"]};
}

function parseManifest(value: unknown, path: string, runId: string): RuntimeSmokeManifest {
  if (!isRecord(value)) {
    throw runtimeError(`invalid runtime smoke manifest: ${path}`, "runtime_smoke_manifest_invalid");
  }
  const agents = value["agents"];
  const prompts = value["prompt_paths"];
  const agentA = Array.isArray(agents) ? runtimeAgent(agents[0], "agent_a") : null;
  const agentB = Array.isArray(agents) ? runtimeAgent(agents[1], "agent_b") : null;
  if (
    value["run_id"] !== runId ||
    value["scenario"] !== RUNTIME_SMOKE_SCENARIO ||
    typeof value["project_dir"] !== "string" ||
    typeof value["resource_id"] !== "string" ||
    typeof value["created_at"] !== "string" ||
    !Number.isFinite(Date.parse(value["created_at"])) ||
    !agentA ||
    !agentB ||
    !isRecord(prompts) ||
    typeof prompts["agent_a"] !== "string" ||
    typeof prompts["agent_b"] !== "string"
  ) {
    throw runtimeError(`invalid runtime smoke manifest: ${path}`, "runtime_smoke_manifest_invalid");
  }
  try {
    canonicalLocalResourceId(value["resource_id"]);
  } catch (error: unknown) {
    throw runtimeError(`invalid runtime smoke manifest: ${path}`, "runtime_smoke_manifest_invalid", {
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  return {
    run_id: runId,
    scenario: RUNTIME_SMOKE_SCENARIO,
    project_dir: value["project_dir"],
    resource_id: value["resource_id"],
    agents: [agentA, agentB],
    prompt_paths: {agent_a: prompts["agent_a"], agent_b: prompts["agent_b"]},
    created_at: value["created_at"],
  };
}

function readRuntimeManifest(paths: CommonsPaths, runId: string): {
  manifest: RuntimeSmokeManifest;
  path: string;
} {
  if (!RUNTIME_RUN_ID.test(runId)) throw unknownRuntimeRun(runId);
  const root = join(paths.runtimeTests, runId);
  const path = join(root, "manifest.json");
  if (!existsSync(path)) throw unknownRuntimeRun(runId);
  const rootMetadata = lstatSync(root);
  const manifestMetadata = lstatSync(path);
  if (rootMetadata.isSymbolicLink() || manifestMetadata.isSymbolicLink()) {
    throw runtimeError("runtime smoke manifest must not be a symlink", "runtime_smoke_manifest_symlink", {
      path,
    });
  }
  if (!rootMetadata.isDirectory() || !manifestMetadata.isFile()) {
    throw runtimeError(`invalid runtime smoke manifest: ${path}`, "runtime_smoke_manifest_invalid");
  }
  const rootRealPath = realpathSync.native(root);
  let value: unknown;
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    const openedMetadata = fstatSync(descriptor);
    if (!openedMetadata.isFile()) {
      throw runtimeError(
        `invalid runtime smoke manifest: ${path}`,
        "runtime_smoke_manifest_invalid",
      );
    }
    if (openedMetadata.size > MAX_MANIFEST_BYTES) {
      throw runtimeError(
        "runtime smoke manifest exceeds the size limit",
        "runtime_smoke_manifest_too_large",
        {path, max_bytes: MAX_MANIFEST_BYTES},
      );
    }
    value = JSON.parse(readFileSync(descriptor, "utf8")) as unknown;
    const rootAfterRead = lstatSync(root);
    const manifestAfterRead = lstatSync(path);
    if (
      rootAfterRead.isSymbolicLink() ||
      !rootAfterRead.isDirectory() ||
      rootAfterRead.dev !== rootMetadata.dev ||
      rootAfterRead.ino !== rootMetadata.ino ||
      manifestAfterRead.isSymbolicLink() ||
      !manifestAfterRead.isFile() ||
      manifestAfterRead.dev !== openedMetadata.dev ||
      manifestAfterRead.ino !== openedMetadata.ino ||
      realpathSync.native(root) !== rootRealPath ||
      dirname(realpathSync.native(path)) !== rootRealPath
    ) {
      throw runtimeError(
        "runtime smoke manifest path changed while it was being read",
        "runtime_smoke_manifest_changed",
        {path},
      );
    }
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw runtimeError(`invalid runtime smoke manifest: ${path}`, "runtime_smoke_manifest_invalid", {
      cause: error instanceof Error ? error.message : String(error),
    });
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
  const manifest = parseManifest(value, path, runId);
  const expectedPrompts = {
    agent_a: join(root, "agent_a_prompt.md"),
    agent_b: join(root, "agent_b_prompt.md"),
  };
  if (
    manifest.prompt_paths.agent_a !== expectedPrompts.agent_a ||
    manifest.prompt_paths.agent_b !== expectedPrompts.agent_b
  ) {
    throw runtimeError(`invalid runtime smoke manifest: ${path}`, "runtime_smoke_manifest_invalid");
  }
  return {manifest, path};
}

export function prepareRuntimeSmoke(
  dependencies: RuntimeSmokeDependencies,
  options: RuntimeSmokePrepareOptions = {},
): {ok: true; dir: string} & RuntimeSmokeManifest {
  const scenario = options.scenario ?? RUNTIME_SMOKE_SCENARIO;
  if (scenario !== RUNTIME_SMOKE_SCENARIO) {
    throw new CommonsError(`unknown runtime smoke scenario: ${scenario}`);
  }
  const profile = dependencies.identity.require();
  const [runtimeA, runtimeB] = runtimeValues(options.agents ?? "codex,claude-code");
  const runId = dependencies.makeRunId?.() ?? makeCommonsId("runtime");
  if (!RUNTIME_RUN_ID.test(runId)) {
    throw runtimeError("runtime smoke ID factory returned an invalid ID", "runtime_smoke_id_invalid");
  }
  const suffix = runId.slice("runtime_".length, "runtime_".length + 8);
  const project = canonicalProject(options.projectDir ?? dependencies.cwd);
  const resourceId = `env:fixture/runtime-${suffix}`;
  ensureRuntimeRoot(dependencies.paths);
  const root = join(dependencies.paths.runtimeTests, runId);
  try {
    mkdirSync(root, {mode: 0o700, recursive: false});
    chmodSync(root, 0o700);
  } catch (error: unknown) {
    throw runtimeError(`runtime smoke run already exists: ${runId}`, "runtime_smoke_run_exists", {
      run_id: runId,
      cause: error instanceof Error ? error.message : String(error),
    });
  }
  const agentA: RuntimeSmokeAgent = {
    role: "agent_a",
    runtime: runtimeA,
    name: qualifyName(profile, `runtime-a-${suffix}`),
  };
  const agentB: RuntimeSmokeAgent = {
    role: "agent_b",
    runtime: runtimeB,
    name: qualifyName(profile, `runtime-b-${suffix}`),
  };
  const promptPaths = {
    agent_a: join(root, "agent_a_prompt.md"),
    agent_b: join(root, "agent_b_prompt.md"),
  };
  const manifestBase: Omit<RuntimeSmokeManifest, "prompt_paths" | "created_at"> = {
    run_id: runId,
    scenario: RUNTIME_SMOKE_SCENARIO,
    project_dir: project,
    resource_id: resourceId,
    agents: [agentA, agentB] as [RuntimeSmokeAgent, RuntimeSmokeAgent],
  };
  const processId = dependencies.processId ?? process.pid;
  atomicPrivateWrite(promptPaths.agent_a, runtimePrompt("a", manifestBase), processId);
  atomicPrivateWrite(promptPaths.agent_b, runtimePrompt("b", manifestBase), processId);
  const manifest: RuntimeSmokeManifest = {
    ...manifestBase,
    prompt_paths: promptPaths,
    created_at: utcTimestamp(dependencies.now),
  };
  atomicPrivateWrite(join(root, "manifest.json"), `${prettyJson(manifest)}\n`, processId);
  return {ok: true, dir: root, ...manifest};
}

export function verifyRuntimeSmoke(
  dependencies: RuntimeSmokeDependencies,
  runId: string,
): RuntimeSmokeVerification {
  const {manifest, path} = readRuntimeManifest(dependencies.paths, runId);
  const createdAt = Date.parse(manifest.created_at);
  const afterPrepare = (timestamp: string): boolean => {
    const observed = Date.parse(timestamp);
    return Number.isFinite(observed) && observed >= createdAt;
  };
  const expectedNames = manifest.agents.map((agent) => agent.name);
  const belongsToProject = (workspace: string): boolean => {
    try {
      return canonicalProject(workspace) === manifest.project_dir;
    } catch {
      return false;
    }
  };
  const candidateFor = (index: 0 | 1) =>
    dependencies.coordinator.listAgents().filter(
      (agent) =>
        agent.name === expectedNames[index] &&
        agent.runtime === manifest.agents[index].runtime &&
        typeof agent.workspace === "string" &&
        belongsToProject(agent.workspace) &&
        afterPrepare(agent.registered_at),
    );
  const candidatesA = candidateFor(0);
  const candidatesB = candidateFor(1);
  const agentA = candidatesA.length === 1 ? candidatesA[0] : undefined;
  const agentB = candidatesB.length === 1 ? candidatesB[0] : undefined;
  const agents = [agentA, agentB].filter(
    (agent): agent is NonNullable<typeof agent> => agent !== undefined,
  );
  const tasks = dependencies.coordinator.listTasks().filter(
    (task) =>
      afterPrepare(task.created_at) &&
      ((task.task_id === agentA?.task_id && task.owner_agent_id === agentA.agent_id) ||
        (task.task_id === agentB?.task_id && task.owner_agent_id === agentB.agent_id)),
  );
  const taskOwners = new Map(tasks.map((task) => [task.task_id, task.owner_agent_id]));
  const plans = tasks
    .flatMap((task) => dependencies.coordinator.showPlans(task.task_id))
    .filter(
      (plan) =>
        afterPrepare(plan.created_at) &&
        plan.created_by === taskOwners.get(plan.task_id) &&
        ((plan.summary ?? "").includes(runId) || (plan.body ?? "").includes(runId)),
    );
  const messages = dependencies.coordinator
    .listMessages()
    .filter(
      (message) =>
        afterPrepare(message.created_at) &&
        (message.body.includes(runId) || message.body.includes(manifest.resource_id)) &&
        (message.sender_agent_id === agentA?.agent_id ||
          message.sender_agent_id === agentB?.agent_id),
    );
  const canonicalResource = canonicalLocalResourceId(manifest.resource_id);
  const leases = dependencies.coordinator
    .listLeases(false)
    .filter(
      (lease) =>
        lease.canonical_resource_id === canonicalResource &&
        lease.holder_agent_id === agentA?.agent_id &&
        afterPrepare(lease.acquired_at),
    );
  const denials = dependencies.coordinator
    .auditResource(canonicalResource, 1_000)
    .filter(
      (event) =>
        event.event_type === "lease.denied" &&
        event.actor_agent_id === agentB?.agent_id &&
        afterPrepare(event.created_at) &&
        event.payload.includes(manifest.resource_id),
    );
  const planCreators = new Set(plans.map((plan) => plan.created_by));
  const agentABroadcast = messages.some(
    (message) =>
      message.sender_agent_id === agentA?.agent_id &&
      message.recipient_agent_id === null &&
      message.task_id === agentA?.task_id,
  );
  const agentBDirect = messages.some(
    (message) =>
      message.sender_agent_id === agentB?.agent_id &&
      message.recipient_agent_id === agentA?.agent_id &&
      message.task_id === agentB?.task_id,
  );
  let boardStatusContainsRun = false;
  const boardStatusPath = join(dependencies.paths.board, "status.json");
  if (existsSync(boardStatusPath) && agentA && agentB) {
    const boardRecordMatches = (
      kind: "agents" | "tasks",
      id: string,
      key: "agent_id" | "task_id",
    ): boolean => {
      try {
        const value = JSON.parse(
          readFileSync(join(dependencies.paths.board, kind, `${id}.json`), "utf8"),
        ) as unknown;
        return isRecord(value) && value[key] === id;
      } catch {
        return false;
      }
    };
    boardStatusContainsRun =
      typeof agentA.task_id === "string" &&
      typeof agentB.task_id === "string" &&
      boardRecordMatches("agents", agentA.agent_id, "agent_id") &&
      boardRecordMatches("agents", agentB.agent_id, "agent_id") &&
      boardRecordMatches("tasks", agentA.task_id, "task_id") &&
      boardRecordMatches("tasks", agentB.task_id, "task_id");
  }
  const checks = {
    agent_a_registered: agentA !== undefined,
    agent_b_registered: agentB !== undefined,
    plan_published:
      planCreators.has(agentA?.agent_id ?? null) &&
      planCreators.has(agentB?.agent_id ?? null),
    message_exchange: agentABroadcast && agentBDirect,
    lease_recorded: leases.length > 0,
    lease_denial_recorded: denials.length > 0,
    board_status_exists: boardStatusContainsRun,
  };
  return {
    ok: Object.values(checks).every(Boolean),
    run_id: runId,
    scenario: manifest.scenario,
    resource_id: manifest.resource_id,
    checks,
    counts: {
      agents: agents.length,
      plans: plans.length,
      messages: messages.length,
      leases: leases.length,
      denials: denials.length,
    },
    manifest: path,
  };
}
