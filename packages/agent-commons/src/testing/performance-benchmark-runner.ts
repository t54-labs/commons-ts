import Database from "better-sqlite3";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {createServer as createNetServer} from "node:net";
import {basename, dirname, join, resolve} from "node:path";
import {monitorEventLoopDelay, performance} from "node:perf_hooks";
import {fileURLToPath} from "node:url";
import {createCommonsPaths} from "../config/index.js";
import {createRelayServer} from "../relay/index.js";
import {openRelayStore, type RelayStore} from "../storage/index.js";
import {
  assertReleaseCandidateMatchesRepository,
  captureRepositoryEvidence,
  sha256File,
  verifyReleaseCandidate,
  type ReleaseCandidateEvidence,
  type RepositoryEvidence,
  type VerifiedReleaseCandidate,
} from "./evidence-identity.js";

interface RuntimeCommand {
  label: "typescript" | "python";
  command: string;
  prefix: string[];
}

interface Distribution {
  runs: number;
  p50_ms: number;
  p95_ms: number;
  max_ms: number;
}

interface ProcessInvocation {
  duration_ms: number;
  value: unknown;
}

interface RunningRelay {
  child: ChildProcess;
  url: string;
  startup_ms: number;
  output: () => string;
}

interface BudgetViolation {
  metric: string;
  actual: number;
  budget: number;
  comparison: "absolute" | "python_ratio";
}

interface CliMeasurements {
  startup: Distribution;
  register: Distribution;
  broadcast: Distribution;
  inbox: Distribution;
  agent_list: Distribution;
  lease_acquire: Distribution;
}

interface RelayLoadMeasurements {
  requests: Distribution;
  event_loop_p99_ms: number;
  event_loop_max_ms: number;
}

interface RelayMemoryMeasurements {
  rss_before_mib: number;
  rss_after_fixture_mib: number;
  rss_absolute_mib: number;
  rss_growth_mib: number;
}

interface RelayMeasurements {
  startup: {typescript: Distribution; python: Distribution};
  fixture: {
    agents: number;
    tasks: number;
    leases: number;
    broadcasts: number;
    setup_ms: number;
  };
  console: {
    direct: Record<string, Distribution>;
    local_http: Record<string, Distribution>;
    http: {
      typescript: Record<string, Distribution>;
      python: Record<string, Distribution>;
    };
  };
  sse_fanout: Distribution;
  load: RelayLoadMeasurements;
  memory: RelayMemoryMeasurements;
  database_mib: number;
}

interface ContainerMeasurements {
  artifact: string;
  base_image: string;
  base_image_pull_seconds: number;
  image_id: string;
  sha256: string;
  tarball_mib: number;
  image_mib: number;
  build_seconds: number;
  user: string;
  smoke: Record<string, unknown>;
}

interface BenchmarkMeasurements {
  cli: {typescript: CliMeasurements; python: CliMeasurements};
  relay: RelayMeasurements;
  container: ContainerMeasurements;
}

interface PerformanceReport {
  schema_version: 2;
  generated_at: string;
  package_version: string;
  evidence: {
    release_candidate?: ReleaseCandidateEvidence;
    repository?: RepositoryEvidence;
  };
  environment: {
    node: string;
    platform: NodeJS.Platform;
    architecture: string;
    cpu_count: number;
    docker_server: string | null;
  };
  budgets: typeof budgets;
  status: "running" | "passed" | "failed" | "error";
  measurements: Partial<BenchmarkMeasurements>;
  violations: BudgetViolation[];
  error?: {name: string; message: string};
}

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const repositoryRoot = resolve(packageRoot, "../..");
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const reportPath = resolve(
  process.env["COMMONS_PERFORMANCE_REPORT"]
    ?? join(repositoryRoot, ".cache", "performance", "m10-performance-report.json"),
);
const relayToken = "commons-performance-relay-token";
const projectId = "performance-large";
const containerBaseImage =
  "registry-1.docker.io/library/node:24.14.0-bookworm-slim@sha256:d8e448a56fc63242f70026718378bd4b00f8c82e78d20eefb199224a4d8e33d8";
const kibibyte = 1024;
const mebibyte = 1024 * kibibyte;

const budgets = {
  cli: {
    startup_p95_ms: 600,
    read_p95_ms: 800,
    write_p95_ms: 1_000,
    python_p50_ratio: 4.5,
  },
  relay: {
    startup_p95_ms: 2_500,
    startup_python_p50_ratio: 5,
    console_query_p95_ms: 250,
    console_python_p50_ratio: 4,
    sse_fanout_p95_ms: 300,
    sse_fanout_max_ms: 750,
    message_http_p95_ms: 1_000,
    event_loop_p99_ms: 250,
    event_loop_max_ms: 500,
    rss_absolute_mib: 1_024,
    rss_growth_mib: 640,
    database_mib: 384,
  },
  container: {
    image_mib: 384,
    build_seconds: 300,
  },
} as const;

function round(value: number, digits = 3): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function percentile(sorted: readonly number[], fraction: number): number {
  if (sorted.length === 0) throw new Error("cannot summarize an empty benchmark");
  const index = Math.max(0, Math.min(sorted.length - 1, Math.ceil(sorted.length * fraction) - 1));
  return sorted[index]!;
}

function distribution(samples: readonly number[]): Distribution {
  const sorted = [...samples].sort((left, right) => left - right);
  return {
    runs: sorted.length,
    p50_ms: round(percentile(sorted, 0.5)),
    p95_ms: round(percentile(sorted, 0.95)),
    max_ms: round(sorted.at(-1)!),
  };
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function safeEnvironment(home: string): NodeJS.ProcessEnv {
  const sensitive = /(^|_)(AUTH|COOKIE|CREDENTIALS?|PASS(?:WORD|WD)?|PRIVATE_KEY|SECRET|TOKEN)(_|$)/iu;
  const inherited = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      return !key.startsWith("COMMONS_") && !sensitive.test(key);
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

function runtimeCommand(label: RuntimeCommand["label"]): RuntimeCommand {
  if (label === "python") {
    if (!pythonCli || !existsSync(pythonCli)) {
      throw new Error("COMMONS_PYTHON_CLI must point to the frozen Python oracle executable");
    }
    return {label, command: pythonCli, prefix: []};
  }
  if (!existsSync(typescriptCli)) throw new Error(`TypeScript CLI is not built: ${typescriptCli}`);
  return {label, command: process.execPath, prefix: [typescriptCli]};
}

function invoke(
  runtime: RuntimeCommand,
  home: string,
  argv: readonly string[],
  timeoutMilliseconds = 15_000,
): ProcessInvocation {
  const startedAt = performance.now();
  const result = spawnSync(runtime.command, [...runtime.prefix, ...argv, "--json"], {
    cwd: home,
    encoding: "utf8",
    env: safeEnvironment(home),
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    timeout: timeoutMilliseconds,
  });
  const duration = performance.now() - startedAt;
  if (result.error) {
    throw new Error(
      `${runtime.label} CLI failed: ${result.error.message}\n${result.stdout}\n${result.stderr}`,
      {cause: result.error},
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `${runtime.label} CLI failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`,
    );
  }
  if (result.stderr.trim()) {
    throw new Error(`${runtime.label} CLI wrote unexpected stderr: ${result.stderr}`);
  }
  return {duration_ms: duration, value: JSON.parse(result.stdout) as unknown};
}

function measureProcess(
  runtime: RuntimeCommand,
  home: string,
  buildArgv: (index: number) => readonly string[],
  options: {runs?: number; warmups?: number; after?: (value: unknown, index: number) => void} = {},
): Distribution {
  const runs = options.runs ?? 21;
  const warmups = options.warmups ?? 3;
  const samples: number[] = [];
  for (let index = -warmups; index < runs; index += 1) {
    const result = invoke(runtime, home, buildArgv(index));
    options.after?.(result.value, index);
    if (index >= 0) samples.push(result.duration_ms);
  }
  return distribution(samples);
}

function object(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new Error("expected benchmark command to return an object");
}

function benchmarkCli(runtime: RuntimeCommand, temporaryRoots: string[]) {
  const root = mkdtempSync(join(tmpdir(), `commons-performance-${runtime.label}-`));
  temporaryRoots.push(root);
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  mkdirSync(home, {recursive: true});
  mkdirSync(workspace, {recursive: true});

  const startup = measureProcess(runtime, home, () => ["version"]);
  invoke(runtime, home, ["user", "set", "--name", "Performance"]);
  const sender = object(invoke(runtime, home, [
    "agent",
    "register",
    "--runtime",
    "codex",
    "--workspace",
    workspace,
    "--name",
    "performance-sender",
  ]).value);
  const recipient = object(invoke(runtime, home, [
    "agent",
    "register",
    "--runtime",
    "claude-code",
    "--workspace",
    workspace,
    "--name",
    "performance-reader",
  ]).value);
  const senderId = String(sender["agent_id"]);
  const recipientId = String(recipient["agent_id"]);

  const register = measureProcess(runtime, home, (index) => [
    "agent",
    "register",
    "--runtime",
    index % 2 === 0 ? "codex" : "claude-code",
    "--workspace",
    workspace,
    "--name",
    `performance-agent-${String(index + 10).padStart(3, "0")}`,
  ]);
  const broadcast = measureProcess(runtime, home, (index) => [
    "msg",
    "broadcast",
    `Performance message ${String(index + 10).padStart(3, "0")}`,
    "--sender",
    senderId,
  ]);
  const inbox = measureProcess(runtime, home, () => ["inbox", "--agent", recipientId]);
  const agentList = measureProcess(runtime, home, () => ["agent", "list"]);
  const lease = measureProcess(
    runtime,
    home,
    (index) => [
      "lease",
      "acquire",
      `path:performance/file-${String(index + 10).padStart(3, "0")}`,
      "--mode",
      "exclusive",
      "--agent",
      senderId,
      "--reason",
      "M10.7 benchmark",
    ],
    {
      after: (value) => {
        const grant = object(value);
        invoke(runtime, home, [
          "lease",
          "release",
          String(grant["lease_id"]),
          "--agent",
          senderId,
          "--fencing-epoch",
          String(grant["fencing_epoch"]),
        ]);
      },
    },
  );

  return {startup, register, broadcast, inbox, agent_list: agentList, lease_acquire: lease};
}

async function stopChild(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise<void>((resolveExit) => child.once("exit", () => resolveExit()));
  child.kill("SIGTERM");
  const timer = setTimeout(() => child.kill("SIGKILL"), 3_000);
  await exited.finally(() => clearTimeout(timer));
}

async function availableTcpPort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen({host: "127.0.0.1", port: 0}, () => resolveListen());
  });
  const address = server.address();
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
  if (!address || typeof address === "string") throw new Error("failed to allocate a TCP port");
  return address.port;
}

async function startRelayProcess(
  runtime: RuntimeCommand,
  home: string,
  databasePath?: string,
): Promise<RunningRelay> {
  const port = await availableTcpPort();
  const startedAt = performance.now();
  let stdout = "";
  let stderr = "";
  const child = spawn(
    runtime.command,
    [
      ...runtime.prefix,
      "relay",
      "serve",
      "--port",
      String(port),
      ...(databasePath === undefined ? [] : ["--db", databasePath]),
    ],
    {
      cwd: home,
      env: {
        ...safeEnvironment(home),
        COMMONS_RELAY_TOKEN: relayToken,
        COMMONS_CONSOLE_TOKEN: relayToken,
        COMMONS_WORKSPACE_ID: "performance-workspace",
        COMMONS_WORKSPACE_NAME: "Performance Workspace",
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.stdout?.setEncoding("utf8");
  child.stderr?.setEncoding("utf8");
  child.stdout?.on("data", (chunk: string) => {
    stdout += chunk;
  });
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });

  let url: string;
  try {
    url = await new Promise<string>((resolveAddress, rejectAddress) => {
      let settled = false;
      let poll: NodeJS.Timeout | undefined;
      let timeout: NodeJS.Timeout | undefined;
      const finish = (error: Error | null, address?: string): void => {
        if (settled) return;
        settled = true;
        if (poll !== undefined) clearInterval(poll);
        if (timeout !== undefined) clearTimeout(timeout);
        child.off("error", onError);
        child.off("exit", onExit);
        if (error) rejectAddress(error);
        else resolveAddress(address!);
      };
      const inspect = (): void => {
        const output = `${stdout}\n${stderr}`;
        const match = /commons relay listening on (http:\/\/[^\s]+)/u.exec(output);
        if (match?.[1]) finish(null, match[1]);
      };
      const onError = (error: Error): void => finish(error);
      const onExit = (): void => finish(new Error(
        `${runtime.label} Relay exited before listening: ${stdout}\n${stderr}`,
      ));
      poll = setInterval(inspect, 10);
      timeout = setTimeout(() => finish(new Error(
        `timed out waiting for ${runtime.label} Relay: ${stdout}\n${stderr}`,
      )), 15_000);
      child.once("error", onError);
      child.once("exit", onExit);
      inspect();
    });
  } catch (error: unknown) {
    await stopChild(child);
    throw error;
  }
  try {
    const health = await fetch(`${url}/health`);
    if (health.ok) await health.arrayBuffer();
    else throw new Error(`${runtime.label} Relay health check failed with ${health.status}`);
  } catch (error: unknown) {
    await stopChild(child);
    throw new Error(`${runtime.label} Relay health check failed: ${stdout}\n${stderr}`, {cause: error});
  }
  return {
    child,
    url,
    startup_ms: performance.now() - startedAt,
    output: () => `${stdout}\n${stderr}`,
  };
}

async function benchmarkRelayStartup(
  runtime: RuntimeCommand,
  temporaryRoots: string[],
): Promise<Distribution> {
  const samples: number[] = [];
  for (let index = 0; index < 5; index += 1) {
    const root = mkdtempSync(join(tmpdir(), `commons-relay-startup-${runtime.label}-`));
    temporaryRoots.push(root);
    const relay = await startRelayProcess(runtime, root);
    samples.push(relay.startup_ms);
    await stopChild(relay.child);
  }
  return distribution(samples);
}

function measureSync(action: () => unknown, runs = 30, warmups = 5): Distribution {
  const samples: number[] = [];
  for (let index = -warmups; index < runs; index += 1) {
    const startedAt = performance.now();
    action();
    const duration = performance.now() - startedAt;
    if (index >= 0) samples.push(duration);
  }
  return distribution(samples);
}

async function measureAsync(action: () => Promise<unknown>, runs = 15, warmups = 3) {
  const samples: number[] = [];
  for (let index = -warmups; index < runs; index += 1) {
    const startedAt = performance.now();
    await action();
    const duration = performance.now() - startedAt;
    if (index >= 0) samples.push(duration);
  }
  return distribution(samples);
}

function buildLargeRelayFixture(root: string): {
  store: RelayStore;
  fixture_ms: number;
  rss_before: number;
  rss_after: number;
} {
  let sequence = 0;
  const rssBefore = process.memoryUsage().rss;
  const store = openRelayStore({
    paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
    now: () => new Date("2026-08-09T12:00:00Z"),
    nowSeconds: () => Date.parse("2026-08-09T12:00:00Z") / 1_000,
    makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
    requireUserPrefix: false,
  });
  const startedAt = performance.now();
  for (let index = 0; index < 500; index += 1) {
    store.registerAgent({
      project_id: projectId,
      agent_id: `agent_${String(index).padStart(16, "0")}`,
      runtime: index % 2 === 0 ? "codex" : "claude-code",
      handle: `performance-agent-${String(index).padStart(3, "0")}`,
      host: `fixture-host-${String(index % 25).padStart(2, "0")}`,
      workspace: `fixture-workspace-${String(index % 20).padStart(2, "0")}`,
    });
  }
  for (let index = 0; index < 200; index += 1) {
    store.createTask({
      project_id: projectId,
      title: `Performance task ${String(index).padStart(3, "0")}`,
      owner_agent_id: `agent_${String(index).padStart(16, "0")}`,
      status: index % 10 === 0 ? "blocked" : "in_progress",
      progress_percent: index % 100,
    });
  }
  for (let index = 0; index < 100; index += 1) {
    store.acquireLease({
      project_id: projectId,
      resource_id: `path:performance/resource-${String(index).padStart(3, "0")}`,
      holder_agent_id: `agent_${String(index).padStart(16, "0")}`,
      mode: "exclusive",
      ttl: "2h",
      reason: "M10.7 fixture",
    });
  }
  for (let index = 0; index < 1_000; index += 1) {
    store.sendMessage({
      project_id: projectId,
      sender_agent_id: `agent_${String(index % 500).padStart(16, "0")}`,
      recipient: "broadcast",
      message_type: index % 5 === 0 ? "plan" : "status",
      body: `Production-shaped benchmark message ${String(index).padStart(4, "0")}`,
    });
  }
  return {
    store,
    fixture_ms: performance.now() - startedAt,
    rss_before: rssBefore,
    rss_after: process.memoryUsage().rss,
  };
}

function maximumEventId(databasePath: string): number {
  const database = new Database(databasePath, {readonly: true});
  try {
    return Number(database.prepare("SELECT COALESCE(MAX(event_id), 0) FROM audit_events").pluck().get());
  } finally {
    database.close();
  }
}

async function readActivityEvent(response: Response, startedAt: number): Promise<number> {
  if (!response.body) throw new Error("SSE response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffered = "";
  try {
    for (;;) {
      const result = await reader.read();
      if (result.done) throw new Error("SSE stream ended before an activity event");
      buffered += decoder.decode(result.value, {stream: true});
      if (buffered.includes("event: activity\n")) return performance.now() - startedAt;
      if (buffered.length > 1_048_576) throw new Error("SSE benchmark exceeded its buffer limit");
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

async function withTimeout<T>(promise: Promise<T>, milliseconds: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`${label} exceeded ${milliseconds} ms`)), milliseconds);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function sessionCookie(response: Response): string {
  const value = response.headers.get("set-cookie");
  if (!value?.includes("commons_console_session=")) {
    throw new Error("Console login did not return the expected session cookie");
  }
  return value.split(";", 1)[0]!;
}

async function loginConsole(url: string): Promise<string> {
  const response = await fetch(`${url}/v1/console/session`, {
    method: "POST",
    headers: {"Content-Type": "application/json"},
    body: JSON.stringify({token: relayToken}),
  });
  if (!response.ok) {
    throw new Error(`Console login failed with ${response.status}: ${await response.text()}`);
  }
  await response.arrayBuffer();
  return sessionCookie(response);
}

async function requireSuccessfulResponse(response: Response, label: string): Promise<void> {
  if (!response.ok) {
    throw new Error(`${label} failed with ${response.status}: ${await response.text()}`);
  }
  await response.arrayBuffer();
}

function benchmarkDirectConsole(store: RelayStore): Record<string, Distribution> {
  const workspace = {
    id: "performance-workspace",
    name: "Performance Workspace",
    relay: "commons-relay",
  } as const;
  return {
    overview: measureSync(() => store.consoleOverview(workspace)),
    project_overview: measureSync(() => store.consoleProjectOverview(projectId)),
    agents: measureSync(() => store.consoleAgentsPage(projectId, {filter: "all", limit: 100})),
    broadcasts: measureSync(() => store.consoleMessagesPage(projectId, "broadcast", {limit: 100})),
  };
}

async function benchmarkConsoleHttp(url: string): Promise<Record<string, Distribution>> {
  const cookie = await loginConsole(url);
  const encodedProject = encodeURIComponent(projectId);
  const endpoints = {
    overview: "/v1/console/overview",
    project_overview: `/v1/console/projects/${encodedProject}/summary`,
    agents: `/v1/console/projects/${encodedProject}/agents?limit=100&filter=all`,
    broadcasts: `/v1/console/projects/${encodedProject}/broadcasts?limit=100`,
  } as const;
  const results: Record<string, Distribution> = {};
  for (const [name, endpoint] of Object.entries(endpoints)) {
    results[name] = await measureAsync(async () => {
      await requireSuccessfulResponse(
        await fetch(`${url}${endpoint}`, {headers: {Cookie: cookie}}),
        `Console ${name}`,
      );
    });
  }
  return results;
}

async function benchmarkSseFanout(url: string, store: RelayStore): Promise<Distribution> {
  const subscriberCount = 24;
  const after = maximumEventId(store.path);
  const controllers = Array.from({length: subscriberCount}, () => new AbortController());
  const headers = {Authorization: `Bearer ${relayToken}`};
  const responses = await Promise.all(
    controllers.map(async (controller) => {
      const response = await fetch(
        `${url}/v1/events?project_id=${encodeURIComponent(projectId)}&after=${String(after)}`,
        {headers, signal: controller.signal},
      );
      if (!response.ok) throw new Error(`SSE subscription failed with ${response.status}`);
      return response;
    }),
  );
  const startedAt = performance.now();
  const readers = responses.map(async (response) => readActivityEvent(response, startedAt));
  try {
    await requireSuccessfulResponse(
      await fetch(`${url}/v1/messages`, {
        method: "POST",
        headers: {
          ...headers,
          "Content-Type": "application/json",
          "X-Commons-Project": projectId,
        },
        body: JSON.stringify({
          sender_agent_id: "agent_0000000000000000",
          recipient: "broadcast",
          message_type: "status",
          body: "M10.7 SSE fanout benchmark",
        }),
      }),
      "SSE trigger message",
    );
    return distribution(await withTimeout(Promise.all(readers), 5_000, "SSE fanout"));
  } finally {
    for (const controller of controllers) controller.abort();
    await Promise.allSettled(readers);
  }
}

async function benchmarkRelayLoad(url: string): Promise<{
  requests: Distribution;
  event_loop_p99_ms: number;
  event_loop_max_ms: number;
}> {
  const histogram = monitorEventLoopDelay({resolution: 10});
  const headers = {
    Authorization: `Bearer ${relayToken}`,
    "Content-Type": "application/json",
    "X-Commons-Project": projectId,
  };
  histogram.enable();
  await delay(25);
  const samples = await Promise.all(
    Array.from({length: 24}, async (_unused, index) => {
      const startedAt = performance.now();
      await requireSuccessfulResponse(
        await fetch(`${url}/v1/messages`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            sender_agent_id: `agent_${String(index).padStart(16, "0")}`,
            recipient: "broadcast",
            message_type: "status",
            body: `M10.7 concurrent message ${String(index).padStart(2, "0")}`,
          }),
        }),
        `Concurrent message ${String(index)}`,
      );
      return performance.now() - startedAt;
    }),
  );
  await delay(25);
  histogram.disable();
  return {
    requests: distribution(samples),
    event_loop_p99_ms: round(histogram.percentile(99) / 1_000_000),
    event_loop_max_ms: round(histogram.max / 1_000_000),
  };
}

function runCommand(
  command: string,
  argv: readonly string[],
  options: {cwd: string; environmentHome?: string; timeoutMilliseconds?: number},
): string {
  const result = spawnSync(command, argv, {
    cwd: options.cwd,
    encoding: "utf8",
    env: safeEnvironment(options.environmentHome ?? options.cwd),
    killSignal: "SIGKILL",
    maxBuffer: 64 * 1024 * 1024,
    timeout: options.timeoutMilliseconds ?? 300_000,
  });
  if (result.error) {
    throw new Error(
      `${basename(command)} failed: ${result.error.message}\n${result.stdout}\n${result.stderr}`,
      {cause: result.error},
    );
  }
  if (result.status !== 0) {
    throw new Error(
      `${basename(command)} ${argv.join(" ")} failed (${String(result.status)}):\n${result.stdout}\n${result.stderr}`,
    );
  }
  return result.stdout.trim();
}

function prepareContainerBuildContext(
  temporaryRoots: string[],
  releaseCandidate: VerifiedReleaseCandidate,
): string {
  const root = mkdtempSync(join(tmpdir(), "commons-performance-container-"));
  temporaryRoots.push(root);
  const consoleArtifact = join(root, "console-artifact");
  const context = join(root, "build-context");
  const npmExecPath = process.env["npm_execpath"];
  if (!npmExecPath || !existsSync(npmExecPath)) {
    throw new Error("npm_execpath is required to build the provenance-bound performance image");
  }
  const assembler = join(repositoryRoot, "deploy", "self-hosting", "prepare-context.mjs");
  const consoleBundle = join(repositoryRoot, "apps", "console", "dist");
  runCommand(process.execPath, [npmExecPath, "run", "build:console"], {
    cwd: repositoryRoot,
    environmentHome: root,
  });
  runCommand(process.execPath, [
    assembler,
    "--prepare-console",
    "--console-dist",
    consoleBundle,
    "--output-dir",
    consoleArtifact,
  ], {
    cwd: repositoryRoot,
    environmentHome: root,
  });
  runCommand(process.execPath, [
    assembler,
    "--candidate-dir",
    dirname(releaseCandidate.path),
    "--console-dist",
    consoleArtifact,
    "--output-dir",
    context,
  ], {
    cwd: repositoryRoot,
    environmentHome: root,
  });
  return context;
}

function benchmarkContainer(
  temporaryRoots: string[],
  imageTags: string[],
  releaseCandidate: VerifiedReleaseCandidate,
): ContainerMeasurements {
  const dockerHome = process.env["HOME"] ?? tmpdir();
  const dockerProbe = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 30_000,
  });
  if (dockerProbe.error || dockerProbe.status !== 0) {
    throw new Error("Docker is required for the M10.7 container benchmark");
  }
  const context = prepareContainerBuildContext(temporaryRoots, releaseCandidate);
  const canonicalTarball = join(context, "agent-commons.tgz");
  if (sha256File(canonicalTarball) !== releaseCandidate.evidence.sha256) {
    throw new Error("prepared release candidate digest differs from the verified artifact");
  }

  const tag = `agent-commons-performance:${String(process.pid)}-${String(Date.now())}`;
  imageTags.push(tag);
  const pullStartedAt = performance.now();
  runCommand("docker", ["pull", containerBaseImage], {
    cwd: context,
    environmentHome: dockerHome,
    timeoutMilliseconds: 300_000,
  });
  const baseImagePullSeconds = (performance.now() - pullStartedAt) / 1_000;
  const startedAt = performance.now();
  runCommand("docker", [
    "build",
    "--build-arg",
    `NODE_IMAGE=${containerBaseImage}`,
    "--file",
    "relay.Dockerfile",
    "--tag",
    tag,
    ".",
  ], {
    cwd: context,
    environmentHome: dockerHome,
    timeoutMilliseconds: 300_000,
  });
  const buildSeconds = (performance.now() - startedAt) / 1_000;
  const inspect = runCommand(
    "docker",
    ["image", "inspect", "--format", "{{.Id}}|{{.Size}}|{{.Config.User}}", tag],
    {cwd: context, environmentHome: dockerHome, timeoutMilliseconds: 30_000},
  );
  const [imageId = "", sizeValue, user = ""] = inspect.split("|", 3);
  if (!/^sha256:[a-f0-9]{64}$/u.test(imageId)) throw new Error("Docker reported an invalid image ID");
  const imageBytes = Number(sizeValue);
  if (!Number.isFinite(imageBytes) || imageBytes <= 0) throw new Error("Docker reported an invalid image size");
  if (user !== "node") throw new Error(`Container must run as node, received ${JSON.stringify(user)}`);
  const smokeOutput = runCommand("docker", [
    "run",
    "--rm",
    "--entrypoint",
    "commons",
    tag,
    "version",
    "--json",
  ], {
    cwd: context,
    environmentHome: dockerHome,
    timeoutMilliseconds: 60_000,
  });
  const smoke = object(JSON.parse(smokeOutput) as unknown);
  if (smoke["version"] !== packageVersion()) {
    throw new Error("Exact-tarball container smoke returned an unexpected package version");
  }
  return {
    artifact: releaseCandidate.evidence.name,
    base_image: containerBaseImage,
    base_image_pull_seconds: round(baseImagePullSeconds),
    image_id: imageId,
    sha256: releaseCandidate.evidence.sha256,
    tarball_mib: round(statSync(canonicalTarball).size / mebibyte),
    image_mib: round(imageBytes / mebibyte),
    build_seconds: round(buildSeconds),
    user,
    smoke,
  };
}

function recordAbsoluteViolation(
  violations: BudgetViolation[],
  metric: string,
  actual: number,
  budget: number,
): void {
  if (actual > budget) violations.push({metric, actual: round(actual), budget, comparison: "absolute"});
}

function recordRatioViolation(
  violations: BudgetViolation[],
  metric: string,
  typescript: number,
  python: number,
  budget: number,
): void {
  const actual = typescript / python;
  if (actual > budget) violations.push({metric, actual: round(actual), budget, comparison: "python_ratio"});
}

function evaluateBudgets(measurements: BenchmarkMeasurements): BudgetViolation[] {
  const violations: BudgetViolation[] = [];
  const typescriptCliMeasurements = measurements.cli.typescript;
  const pythonCliMeasurements = measurements.cli.python;
  recordAbsoluteViolation(
    violations,
    "cli.typescript.startup.p95_ms",
    typescriptCliMeasurements["startup"]!.p95_ms,
    budgets.cli.startup_p95_ms,
  );
  for (const name of ["inbox", "agent_list"] as const) {
    recordAbsoluteViolation(
      violations,
      `cli.typescript.${name}.p95_ms`,
      typescriptCliMeasurements[name]!.p95_ms,
      budgets.cli.read_p95_ms,
    );
  }
  for (const name of ["register", "broadcast", "lease_acquire"] as const) {
    recordAbsoluteViolation(
      violations,
      `cli.typescript.${name}.p95_ms`,
      typescriptCliMeasurements[name]!.p95_ms,
      budgets.cli.write_p95_ms,
    );
  }
  for (const name of Object.keys(typescriptCliMeasurements) as Array<keyof CliMeasurements>) {
    recordRatioViolation(
      violations,
      `cli.${name}.typescript_to_python_p50`,
      typescriptCliMeasurements[name]!.p50_ms,
      pythonCliMeasurements[name]!.p50_ms,
      budgets.cli.python_p50_ratio,
    );
  }

  recordAbsoluteViolation(
    violations,
    "relay.typescript.startup.p95_ms",
    measurements.relay.startup.typescript.p95_ms,
    budgets.relay.startup_p95_ms,
  );
  recordRatioViolation(
    violations,
    "relay.startup.typescript_to_python_p50",
    measurements.relay.startup.typescript.p50_ms,
    measurements.relay.startup.python.p50_ms,
    budgets.relay.startup_python_p50_ratio,
  );
  for (const [name, result] of Object.entries(measurements.relay.console.direct)) {
    recordAbsoluteViolation(
      violations,
      `relay.console.direct.${name}.p95_ms`,
      result.p95_ms,
      budgets.relay.console_query_p95_ms,
    );
  }
  const typescriptHttp = measurements.relay.console.http.typescript;
  const pythonHttp = measurements.relay.console.http.python;
  for (const name of Object.keys(typescriptHttp)) {
    recordAbsoluteViolation(
      violations,
      `relay.console.http.typescript.${name}.p95_ms`,
      typescriptHttp[name]!.p95_ms,
      budgets.relay.console_query_p95_ms,
    );
    recordRatioViolation(
      violations,
      `relay.console.http.${name}.typescript_to_python_p50`,
      typescriptHttp[name]!.p50_ms,
      pythonHttp[name]!.p50_ms,
      budgets.relay.console_python_p50_ratio,
    );
  }
  recordAbsoluteViolation(
    violations,
    "relay.sse_fanout.p95_ms",
    measurements.relay.sse_fanout.p95_ms,
    budgets.relay.sse_fanout_p95_ms,
  );
  recordAbsoluteViolation(
    violations,
    "relay.sse_fanout.max_ms",
    measurements.relay.sse_fanout.max_ms,
    budgets.relay.sse_fanout_max_ms,
  );
  recordAbsoluteViolation(
    violations,
    "relay.load.requests.p95_ms",
    measurements.relay.load.requests.p95_ms,
    budgets.relay.message_http_p95_ms,
  );
  recordAbsoluteViolation(
    violations,
    "relay.load.event_loop_p99_ms",
    measurements.relay.load.event_loop_p99_ms,
    budgets.relay.event_loop_p99_ms,
  );
  recordAbsoluteViolation(
    violations,
    "relay.load.event_loop_max_ms",
    measurements.relay.load.event_loop_max_ms,
    budgets.relay.event_loop_max_ms,
  );
  recordAbsoluteViolation(
    violations,
    "relay.memory.rss_absolute_mib",
    measurements.relay.memory.rss_absolute_mib,
    budgets.relay.rss_absolute_mib,
  );
  recordAbsoluteViolation(
    violations,
    "relay.memory.rss_growth_mib",
    measurements.relay.memory.rss_growth_mib,
    budgets.relay.rss_growth_mib,
  );
  recordAbsoluteViolation(
    violations,
    "relay.database_mib",
    measurements.relay.database_mib,
    budgets.relay.database_mib,
  );
  recordAbsoluteViolation(
    violations,
    "container.image_mib",
    measurements.container.image_mib,
    budgets.container.image_mib,
  );
  recordAbsoluteViolation(
    violations,
    "container.build_seconds",
    measurements.container.build_seconds,
    budgets.container.build_seconds,
  );
  return violations;
}

function writeReport(report: PerformanceReport): void {
  mkdirSync(dirname(reportPath), {recursive: true});
  const temporary = `${reportPath}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, {encoding: "utf8", mode: 0o600});
  renameSync(temporary, reportPath);
}

function packageVersion(): string {
  const payload = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  return String(payload.version ?? "unknown");
}

async function main(): Promise<void> {
  const temporaryRoots: string[] = [];
  const imageTags: string[] = [];
  const activeRelays: RunningRelay[] = [];
  let inProcessServer: ReturnType<typeof createRelayServer> | undefined;
  let fixtureStore: RelayStore | undefined;
  const report: PerformanceReport = {
    schema_version: 2,
    generated_at: new Date().toISOString(),
    package_version: packageVersion(),
    evidence: {},
    environment: {
      node: process.version,
      platform: process.platform,
      architecture: process.arch,
      cpu_count: (await import("node:os")).cpus().length,
      docker_server: null,
    },
    budgets,
    status: "running",
    measurements: {},
    violations: [],
  };
  try {
    const repositoryEvidence = captureRepositoryEvidence(repositoryRoot);
    report.evidence.repository = repositoryEvidence;
    const releaseCandidatePath = process.env["COMMONS_RELEASE_CANDIDATE_TARBALL"];
    if (!releaseCandidatePath) {
      throw new Error(
        "COMMONS_RELEASE_CANDIDATE_TARBALL must point to a retained release candidate beside SHA256SUMS",
      );
    }
    const releaseCandidate = verifyReleaseCandidate(releaseCandidatePath);
    assertReleaseCandidateMatchesRepository(releaseCandidate.evidence, repositoryEvidence);
    if (releaseCandidate.evidence.package !== `agent-commons@${packageVersion()}`) {
      throw new Error("release candidate package identity differs from the benchmarked source");
    }
    report.evidence.release_candidate = releaseCandidate.evidence;
    const typescript = runtimeCommand("typescript");
    const python = runtimeCommand("python");
    report.measurements.cli = {
      typescript: benchmarkCli(typescript, temporaryRoots),
      python: benchmarkCli(python, temporaryRoots),
    };
    const relayStartup = {
      typescript: await benchmarkRelayStartup(typescript, temporaryRoots),
      python: await benchmarkRelayStartup(python, temporaryRoots),
    };

    const fixtureRoot = mkdtempSync(join(tmpdir(), "commons-performance-large-"));
    temporaryRoots.push(fixtureRoot);
    const fixture = buildLargeRelayFixture(fixtureRoot);
    fixtureStore = fixture.store;
    const databasePath = fixtureStore.path;
    const directConsole = benchmarkDirectConsole(fixtureStore);
    inProcessServer = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(fixtureRoot, "http-home")}),
      token: relayToken,
      consoleToken: relayToken,
      workspaceId: "performance-workspace",
      workspaceName: "Performance Workspace",
      store: fixtureStore,
      eventPollIntervalMs: 10,
      eventStreamLifetimeMs: 10_000,
      eventBatchSize: 500,
    });
    const address = await inProcessServer.listen({host: "127.0.0.1", port: 0});
    const localConsoleHttp = await benchmarkConsoleHttp(address.url);
    const sseFanout = await benchmarkSseFanout(address.url, fixtureStore);
    const load = await benchmarkRelayLoad(address.url);
    const rssAfterLoad = process.memoryUsage().rss;
    await inProcessServer.close();
    inProcessServer = undefined;
    fixtureStore.close();
    fixtureStore = undefined;

    const externalRoot = mkdtempSync(join(tmpdir(), "commons-performance-external-"));
    temporaryRoots.push(externalRoot);
    const typescriptDatabase = join(externalRoot, "typescript.sqlite3");
    const pythonDatabase = join(externalRoot, "python.sqlite3");
    copyFileSync(databasePath, typescriptDatabase);
    copyFileSync(databasePath, pythonDatabase);
    const externalConsole: RelayMeasurements["console"]["http"] = {
      typescript: {},
      python: {},
    };
    for (const runtime of [typescript, python]) {
      const home = join(externalRoot, `${runtime.label}-home`);
      mkdirSync(home, {recursive: true});
      const relay = await startRelayProcess(
        runtime,
        home,
        runtime.label === "typescript" ? typescriptDatabase : pythonDatabase,
      );
      activeRelays.push(relay);
      externalConsole[runtime.label] = await benchmarkConsoleHttp(relay.url);
      await stopChild(relay.child);
    }

    report.measurements.relay = {
      startup: relayStartup,
      fixture: {
        agents: 500,
        tasks: 200,
        leases: 100,
        broadcasts: 1_000,
        setup_ms: round(fixture.fixture_ms),
      },
      console: {direct: directConsole, local_http: localConsoleHttp, http: externalConsole},
      sse_fanout: sseFanout,
      load,
      memory: {
        rss_before_mib: round(fixture.rss_before / mebibyte),
        rss_after_fixture_mib: round(fixture.rss_after / mebibyte),
        rss_absolute_mib: round(rssAfterLoad / mebibyte),
        rss_growth_mib: round((rssAfterLoad - fixture.rss_before) / mebibyte),
      },
      database_mib: round(statSync(databasePath).size / mebibyte),
    };
    report.measurements.container = benchmarkContainer(
      temporaryRoots,
      imageTags,
      releaseCandidate,
    );
    report.environment.docker_server = runCommand(
      "docker",
      ["version", "--format", "{{.Server.Version}}/{{.Server.Os}}/{{.Server.Arch}}"],
      {
        cwd: repositoryRoot,
        environmentHome: process.env["HOME"] ?? tmpdir(),
        timeoutMilliseconds: 30_000,
      },
    );
    const violations = evaluateBudgets(report.measurements as BenchmarkMeasurements);
    report.violations = violations;
    report.status = violations.length === 0 ? "passed" : "failed";
    if (violations.length > 0) process.exitCode = 1;
  } catch (error: unknown) {
    report.status = "error";
    report.error = {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    };
    process.exitCode = 1;
  } finally {
    if (inProcessServer) await inProcessServer.close().catch(() => undefined);
    if (fixtureStore) fixtureStore.close();
    await Promise.allSettled(activeRelays.map(async (relay) => stopChild(relay.child)));
    for (const tag of imageTags) {
      spawnSync("docker", ["image", "rm", "--force", tag], {encoding: "utf8", timeout: 30_000});
    }
    for (const root of temporaryRoots.toReversed()) rmSync(root, {force: true, recursive: true});
    writeReport(report);
  }

  process.stdout.write(
    `${JSON.stringify({status: report.status, report: reportPath, violations: report.violations}, null, 2)}\n`,
  );
}

await main();
