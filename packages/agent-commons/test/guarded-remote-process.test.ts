import Database from "better-sqlite3";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {createServer as createHttpServer, type Server as HttpServer} from "node:http";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

type RuntimeLabel = "python" | "typescript";

interface Runtime {
  label: RuntimeLabel;
  command: string;
  prefix: string[];
}

interface Invocation {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

interface RunningRelay {
  child: ChildProcess;
  databasePath: string;
  stop(): Promise<void>;
  url: string;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const relayProcesses: RunningRelay[] = [];
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-guarded-remote-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runtime(label: RuntimeLabel): Runtime {
  if (label === "python") {
    if (!pythonCli) throw new Error("COMMONS_PYTHON_CLI is required for the Python Relay matrix");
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

async function listenHttp(server: HttpServer): Promise<string> {
  const port = await reservePort();
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  return `http://127.0.0.1:${port}`;
}

async function closeHttp(server: HttpServer): Promise<void> {
  if (!server.listening) return;
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
}

async function waitForRelay(child: ChildProcess, url: string, output: () => string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`Relay exited before readiness: ${output()}`);
    }
    try {
      const response = await fetch(`${url}/health`, {signal: AbortSignal.timeout(100)});
      if (response.ok && ((await response.json()) as {ok?: unknown}).ok === true) return;
    } catch {
      // The process is still starting.
    }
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

async function startRelay(label: RuntimeLabel, root: string, token: string): Promise<RunningRelay> {
  const relayRuntime = runtime(label);
  const port = await reservePort();
  const url = `http://127.0.0.1:${port}`;
  const databasePath = join(root, `${label}-relay.db`);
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
        COMMONS_HOME: join(root, `${label}-relay-home`),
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
    url,
    stop: async () => stopProcess(child),
  };
  relayProcesses.push(running);
  await waitForRelay(child, url, () => `${stdout.join("")}\n${stderr.join("")}`);
  return running;
}

function normalizedArgv(argv: readonly string[]): string[] {
  const separatorIndex = argv.indexOf("--");
  return separatorIndex === -1
    ? [...argv, "--json"]
    : [...argv.slice(0, separatorIndex), "--json", ...argv.slice(separatorIndex)];
}

function clientEnvironment(home: string, token: string): NodeJS.ProcessEnv {
  return {
    ...process.env,
    COMMONS_HOME: home,
    GUARDED_RELAY_TOKEN: token,
    HTTP_PROXY: "not-a-url",
    HTTPS_PROXY: "not-a-url",
    NO_PROXY: "",
  };
}

function invoke(home: string, workspace: string, token: string, ...argv: string[]): Invocation {
  const result = spawnSync(process.execPath, [typescriptCli, ...normalizedArgv(argv)], {
    cwd: workspace,
    encoding: "utf8",
    env: clientEnvironment(home, token),
    timeout: 20_000,
  });
  if (result.error) throw result.error;
  return {exitCode: result.status, stderr: result.stderr, stdout: result.stdout};
}

function git(cwd: string, ...argv: string[]): string {
  const result = spawnSync("git", argv, {cwd, encoding: "utf8"});
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`git failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`);
  }
  return result.stdout.trim();
}

function invokeJson<T = Record<string, unknown>>(
  home: string,
  workspace: string,
  token: string,
  ...argv: string[]
): T {
  const result = invoke(home, workspace, token, ...argv);
  if (result.exitCode !== 0) {
    throw new Error(`CLI failed (${String(result.exitCode)}): ${result.stdout}\n${result.stderr}`);
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as T;
}

function configureRemoteWorkspace(
  home: string,
  workspace: string,
  token: string,
  relayUrl: string,
): void {
  invokeJson(home, workspace, token, "user", "set", "--name", "Sergio");
  invokeJson(
    home,
    workspace,
    token,
    "remote",
    "add",
    "default",
    "--url",
    relayUrl,
    "--token-env",
    "GUARDED_RELAY_TOKEN",
    "--project",
    "matrix",
  );
  invokeJson(
    home,
    workspace,
    token,
    "scope",
    "enroll",
    "--workspace",
    workspace,
    "--mode",
    "remote",
    "--remote",
    "default",
    "--project",
    "matrix",
  );
}

function registerAgent(
  home: string,
  workspace: string,
  token: string,
  handle: string,
): string {
  const agent = invokeJson<Record<string, unknown>>(
    home,
    workspace,
    token,
    "remote",
    "agent",
    "register",
    "--runtime",
    "codex",
    "--workspace",
    workspace,
    "--handle",
    handle,
  );
  return String(agent["agent_id"]);
}

async function waitForFile(path: string): Promise<void> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(path)) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for file: ${path}`);
}

async function waitForActiveLease(
  home: string,
  workspace: string,
  token: string,
  resourceId: string,
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const leases = invokeJson<Array<Record<string, unknown>>>(
      home,
      workspace,
      token,
      "remote",
      "lease",
      "list",
      "--active",
    );
    const lease = leases.find((candidate) => candidate["resource_id"] === resourceId);
    if (lease) return lease;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
  }
  throw new Error(`timed out waiting for active Relay lease: ${resourceId}`);
}

afterEach(async () => {
  await Promise.all(relayProcesses.splice(0).map(async (relay) => relay.stop()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay-backed guarded process execution", () => {
  const relayLabels: RuntimeLabel[] = pythonCli ? ["typescript", "python"] : ["typescript"];

  it("preserves a Relay renewal policy denial and records a durable failed outcome", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "policy-client-home");
    const workspace = join(root, "policy-workspace");
    mkdirSync(workspace);
    const token = "guarded-policy-token";
    const resourceId = "server:matrix/policy-denial";
    const lease = {
      lease_id: "lease_policy_fixture",
      project_id: "matrix",
      resource_id: resourceId,
      canonical_resource_id: resourceId,
      mode: "exclusive",
      holder_agent_id: "agent_policy_fixture",
      reason: null,
      state: "active",
      fencing_epoch: 1,
      acquired_at: new Date().toISOString(),
      expires_at: Date.now() / 1_000 + 60,
      released_at: null,
    };
    const heartbeats: string[] = [];
    let outcomeBody = "";
    const server = createHttpServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length === 0
        ? {}
        : JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
      const send = (status: number, payload: unknown): void => {
        response.writeHead(status, {"Content-Type": "application/json"});
        response.end(JSON.stringify(payload));
      };
      if (request.method === "POST" && path === "/v1/agents/heartbeat") {
        heartbeats.push(String(body["status"]));
        send(200, {
          agent_id: body["agent_id"],
          project_id: "matrix",
          status: body["status"],
        });
        return;
      }
      if (request.method === "POST" && path === "/v1/leases/acquire") {
        send(200, lease);
        return;
      }
      if (request.method === "GET" && path === "/v1/leases") {
        send(200, [lease]);
        return;
      }
      if (request.method === "POST" && path === `/v1/leases/${lease.lease_id}/renew`) {
        send(409, {
          error: "stale fencing epoch",
          error_code: "stale_fencing_epoch",
          error_source: "commons-relay",
          details: {
            project_id: "matrix",
            lease_id: lease.lease_id,
            expected_fencing_epoch: 2,
          },
        });
        return;
      }
      if (request.method === "POST" && path === "/v1/messages") {
        outcomeBody = String(body["body"]);
        send(200, {message_id: "msg_policy_outcome", ...body});
        return;
      }
      send(404, {error: "not found"});
    });
    const relayUrl = await listenHttp(server);
    configureRemoteWorkspace(home, workspace, token, relayUrl);
    const wrapper = spawn(
      process.execPath,
      [
        typescriptCli,
        ...normalizedArgv([
          "run",
          "--resource",
          resourceId,
          "--mode",
          "exclusive",
          "--ttl",
          "1s",
          "--reason",
          "token=policy-not-real",
          "--agent",
          lease.holder_agent_id,
          "--",
          process.execPath,
          "-e",
          "process.on('SIGTERM',()=>process.exit(24));setTimeout(()=>process.exit(0),10000)",
        ]),
      ],
      {
        cwd: workspace,
        env: clientEnvironment(home, token),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    wrapper.stdout.setEncoding("utf8");
    wrapper.stderr.setEncoding("utf8");
    wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
    wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
    try {
      const exit = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
        (resolvePromise, reject) => {
          wrapper.once("error", reject);
          wrapper.once("exit", (code, signal) => resolvePromise({code, signal}));
        },
      );

      expect(exit).toEqual({code: 2, signal: null});
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        error_code: "stale_fencing_epoch",
        error_source: "commons-relay",
        details: {expected_fencing_epoch: 2},
      });
      expect(outcomeBody).toContain(`GUARDED FAILED [${lease.lease_id}]`);
      expect(outcomeBody).toContain("exit_code=24");
      expect(outcomeBody).toContain("reason=token=[REDACTED]");
      expect(outcomeBody).not.toContain("policy-not-real");
      expect(heartbeats).toEqual(["busy", "idle"]);
    } finally {
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
      await closeHttp(server);
    }
  }, 15_000);

  it("does not launch a child when cancellation arrives during Relay acquisition", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "cancel-client-home");
    const workspace = join(root, "cancel-workspace");
    mkdirSync(workspace);
    const token = "guarded-cancel-token";
    const resourceId = "server:matrix/cancelled-acquire";
    const childMarker = join(root, "cancelled-child-must-not-run");
    let releaseCount = 0;
    const heartbeats: string[] = [];
    let announceAcquire: (() => void) | undefined;
    const acquireStarted = new Promise<void>((resolvePromise) => {
      announceAcquire = resolvePromise;
    });
    const lease = {
      lease_id: "lease_cancel_fixture",
      project_id: "matrix",
      resource_id: resourceId,
      canonical_resource_id: resourceId,
      mode: "exclusive",
      holder_agent_id: "agent_cancel_fixture",
      reason: null,
      state: "active",
      fencing_epoch: 1,
      acquired_at: new Date().toISOString(),
      expires_at: Date.now() / 1_000 + 60,
      released_at: null,
    };
    const server = createHttpServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length === 0
        ? {}
        : JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
      const send = (status: number, payload: unknown): void => {
        response.writeHead(status, {"Content-Type": "application/json"});
        response.end(JSON.stringify(payload));
      };
      if (request.method === "POST" && path === "/v1/agents/heartbeat") {
        heartbeats.push(String(body["status"]));
        send(200, {agent_id: body["agent_id"], project_id: "matrix", status: body["status"]});
        return;
      }
      if (request.method === "POST" && path === "/v1/leases/acquire") {
        announceAcquire?.();
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 300));
        send(200, lease);
        return;
      }
      if (request.method === "POST" && path === `/v1/leases/${lease.lease_id}/release`) {
        releaseCount += 1;
        send(200, {
          ok: true,
          lease_id: lease.lease_id,
          state: "released",
          newly_released: true,
        });
        return;
      }
      send(404, {error: "not found"});
    });
    const relayUrl = await listenHttp(server);
    configureRemoteWorkspace(home, workspace, token, relayUrl);
    const wrapper = spawn(
      process.execPath,
      [
        typescriptCli,
        ...normalizedArgv([
          "run",
          "--resource",
          resourceId,
          "--mode",
          "exclusive",
          "--agent",
          lease.holder_agent_id,
          "--",
          process.execPath,
          "-e",
          "require('node:fs').writeFileSync(process.argv[1], 'ran')",
          childMarker,
        ]),
      ],
      {
        cwd: workspace,
        env: clientEnvironment(home, token),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    wrapper.stdout.setEncoding("utf8");
    wrapper.stderr.setEncoding("utf8");
    wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
    wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
    try {
      await acquireStarted;
      wrapper.kill("SIGTERM");
      const exit = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
        (resolvePromise, reject) => {
          wrapper.once("error", reject);
          wrapper.once("exit", (code, signal) => resolvePromise({code, signal}));
        },
      );

      expect(exit).toEqual({code: 1, signal: null});
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        error_code: "guarded_command_cancelled",
      });
      expect(existsSync(childMarker)).toBe(false);
      expect(releaseCount).toBe(1);
      expect(heartbeats).toEqual(["busy", "idle"]);
    } finally {
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
      await closeHttp(server);
    }
  }, 10_000);

  it("bounds a half-open ownership check without blocking independent renewal", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "half-open-client-home");
    const workspace = join(root, "half-open-workspace");
    mkdirSync(workspace);
    const token = "guarded-half-open-token";
    const resourceId = "server:matrix/half-open";
    const lease = {
      lease_id: "lease_half_open_fixture",
      project_id: "matrix",
      resource_id: resourceId,
      canonical_resource_id: resourceId,
      mode: "exclusive",
      holder_agent_id: "agent_half_open_fixture",
      reason: null,
      state: "active",
      fencing_epoch: 1,
      acquired_at: new Date().toISOString(),
      expires_at: Date.now() / 1_000 + 60,
      released_at: null,
    };
    let listCount = 0;
    let renewalCount = 0;
    const server = createHttpServer(async (request, response) => {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const body = chunks.length === 0
        ? {}
        : JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
      const path = new URL(request.url ?? "/", "http://fixture.invalid").pathname;
      const send = (status: number, payload: unknown): void => {
        if (response.destroyed) return;
        response.writeHead(status, {"Content-Type": "application/json"});
        response.end(JSON.stringify(payload));
      };
      if (request.method === "POST" && path === "/v1/agents/heartbeat") {
        send(200, {agent_id: body["agent_id"], project_id: "matrix", status: body["status"]});
        return;
      }
      if (request.method === "POST" && path === "/v1/leases/acquire") {
        send(200, lease);
        return;
      }
      if (request.method === "GET" && path === "/v1/leases") {
        listCount += 1;
        if (listCount > 1) await new Promise((resolvePromise) => setTimeout(resolvePromise, 2_000));
        send(200, [lease]);
        return;
      }
      if (request.method === "POST" && path === `/v1/leases/${lease.lease_id}/renew`) {
        renewalCount += 1;
        const previousExpiresAt = lease.expires_at;
        lease.expires_at = Date.now() / 1_000 + 1;
        send(200, {
          ...lease,
          ok: true,
          previous_expires_at: previousExpiresAt,
          ttl_seconds: 1,
        });
        return;
      }
      if (request.method === "POST" && path === "/v1/messages") {
        send(200, {message_id: "msg_half_open_outcome", ...body});
        return;
      }
      send(404, {error: "not found"});
    });
    const relayUrl = await listenHttp(server);
    configureRemoteWorkspace(home, workspace, token, relayUrl);
    const startedAt = Date.now();
    const wrapper = spawn(
      process.execPath,
      [
        typescriptCli,
        ...normalizedArgv([
          "run",
          "--resource",
          resourceId,
          "--mode",
          "exclusive",
          "--ttl",
          "1s",
          "--agent",
          lease.holder_agent_id,
          "--",
          process.execPath,
          "-e",
          "process.on('SIGTERM',()=>process.exit(24));setTimeout(()=>process.exit(0),10000)",
        ]),
      ],
      {
        cwd: workspace,
        env: clientEnvironment(home, token),
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const stdout: string[] = [];
    const stderr: string[] = [];
    wrapper.stdout.setEncoding("utf8");
    wrapper.stderr.setEncoding("utf8");
    wrapper.stdout.on("data", (chunk: string) => stdout.push(chunk));
    wrapper.stderr.on("data", (chunk: string) => stderr.push(chunk));
    try {
      const exit = await new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
        (resolvePromise, reject) => {
          wrapper.once("error", reject);
          wrapper.once("exit", (code, signal) => resolvePromise({code, signal}));
        },
      );
      expect(exit).toEqual({code: 1, signal: null});
      expect(stderr.join("")).toBe("");
      expect(JSON.parse(stdout.join(""))).toMatchObject({
        error_code: "guarded_lease_renewal_failed",
        details: {lease_id: lease.lease_id},
      });
      expect(Date.now() - startedAt).toBeLessThan(3_000);
      expect(renewalCount).toBeGreaterThanOrEqual(1);
      expect(listCount).toBeGreaterThanOrEqual(2);
    } finally {
      if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
      await closeHttp(server);
    }
  }, 8_000);

  for (const relayLabel of relayLabels) {
    it(`guards real child processes through the ${relayLabel} Relay`, async () => {
      const root = makeTemporaryDirectory();
      const home = join(root, "client-home");
      const workspace = join(root, "workspace");
      mkdirSync(workspace);
      const token = `guarded-${relayLabel}-token`;
      const relay = await startRelay(relayLabel, root, token);
      configureRemoteWorkspace(home, workspace, token, relay.url);
      const holder = registerAgent(home, workspace, token, `${relayLabel}-holder`);
      const contender = registerAgent(home, workspace, token, `${relayLabel}-contender`);

      const successfulResource = `server:matrix/${relayLabel}-success`;
      const successful = invoke(
        home,
        workspace,
        token,
        "run",
        "--resource",
        successfulResource,
        "--mode",
        "exclusive",
        "--ttl",
        "1s",
        "--agent",
        holder,
        "--",
        process.execPath,
        "-e",
        "setTimeout(()=>process.stdout.write(JSON.stringify({lease:process.env.COMMONS_LEASE_ID,resource:process.env.COMMONS_RESOURCE_ID,mode:process.env.COMMONS_LEASE_MODE,epoch:process.env.COMMONS_FENCING_EPOCH,project:process.env.COMMONS_PROJECT_ID})),1600)",
      );
      expect(successful.exitCode).toBe(0);
      expect(successful.stderr).toBe("");
      const successfulPayload = JSON.parse(successful.stdout) as {
        exit_code: number;
        stdout: string;
        lease: {
          lease_id: string;
          fencing_epoch: number;
          holder_agent_id: string;
          project_id: string;
          resource_id: string;
          state: string;
        };
      };
      expect(successfulPayload).toMatchObject({
        exit_code: 0,
        lease: {
          project_id: "matrix",
          resource_id: successfulResource,
          holder_agent_id: holder,
          state: "active",
        },
      });
      expect(JSON.parse(successfulPayload.stdout)).toEqual({
        lease: successfulPayload.lease.lease_id,
        resource: successfulResource,
        mode: "exclusive",
        epoch: String(successfulPayload.lease.fencing_epoch),
        project: "matrix",
      });
      expect(successfulPayload).not.toHaveProperty("operation_id");
      expect(
        invokeJson(home, workspace, token, "remote", "lease", "list", "--active"),
      ).toEqual([]);

      const deployResource = `deploy-slot:matrix/${relayLabel}-staging`;
      const deployed = invoke(
        home,
        workspace,
        token,
        "deploy",
        "staging",
        "--resource",
        deployResource,
        "--agent",
        holder,
        "--",
        process.execPath,
        "-e",
        "process.stdout.write('deployed')",
      );
      expect(deployed.exitCode).toBe(0);
      expect(JSON.parse(deployed.stdout)).toMatchObject({
        stdout: "deployed",
        lease: {mode: "exclusive", reason: "staging deploy"},
      });

      for (const wrapper of [
        {
          argv: ["db", "migrate"],
          resource: `db:matrix/${relayLabel}`,
          mode: "maintenance",
          reason: "database migration",
        },
        {
          argv: ["server", "restart"],
          resource: `server:matrix/${relayLabel}-restart`,
          mode: "exclusive",
          reason: "server restart",
        },
      ]) {
        const result = invoke(
          home,
          workspace,
          token,
          ...wrapper.argv,
          "--resource",
          wrapper.resource,
          "--agent",
          holder,
          "--",
          process.execPath,
          "-e",
          "process.stdout.write('wrapped')",
        );
        expect(result.exitCode).toBe(0);
        expect(JSON.parse(result.stdout)).toMatchObject({
          stdout: "wrapped",
          lease: {mode: wrapper.mode, reason: wrapper.reason},
        });
      }

      const bareRemote = join(root, `${relayLabel}-remote.git`);
      const gitWorktree = join(root, `${relayLabel}-git-worktree`);
      mkdirSync(gitWorktree);
      git(root, "init", "--bare", bareRemote);
      git(gitWorktree, "init", "-b", "main");
      git(gitWorktree, "config", "user.name", "Commons Guarded Test");
      git(gitWorktree, "config", "user.email", "commons@example.invalid");
      writeFileSync(join(gitWorktree, "proof.txt"), "initial\n", "utf8");
      git(gitWorktree, "add", "proof.txt");
      git(gitWorktree, "commit", "-m", "Initial proof");
      git(gitWorktree, "remote", "add", "origin", bareRemote);
      git(gitWorktree, "push", "-u", "origin", "main");
      writeFileSync(join(gitWorktree, "proof.txt"), "updated\n", "utf8");
      git(gitWorktree, "add", "proof.txt");
      git(gitWorktree, "commit", "-m", "Update proof");
      invokeJson(
        home,
        gitWorktree,
        token,
        "scope",
        "enroll",
        "--workspace",
        gitWorktree,
        "--mode",
        "remote",
        "--remote",
        "default",
        "--project",
        "matrix",
      );
      const pushed = invoke(
        home,
        gitWorktree,
        token,
        "git",
        "push",
        "--resource",
        `git-branch:matrix/${relayLabel}`,
        "--agent",
        holder,
      );
      expect(pushed.exitCode).toBe(0);
      expect(JSON.parse(pushed.stdout)).toMatchObject({
        lease: {mode: "write", reason: "git push"},
      });
      expect(git(bareRemote, "rev-parse", "refs/heads/main")).toBe(
        git(gitWorktree, "rev-parse", "HEAD"),
      );

      const missingResource = `server:matrix/${relayLabel}-missing`;
      const missing = invoke(
        home,
        workspace,
        token,
        "run",
        "--resource",
        missingResource,
        "--agent",
        holder,
        "--",
        "definitely-not-a-real-command",
      );
      expect(missing.exitCode).toBe(1);
      expect(JSON.parse(missing.stdout)).toMatchObject({
        error: expect.stringContaining("unable to start wrapped command"),
      });
      expect(
        invokeJson(home, workspace, token, "remote", "lease", "list", "--active"),
      ).toEqual([]);

      const browserLease = invokeJson<Record<string, unknown>>(
        home,
        workspace,
        token,
        "browser",
        "claim",
        `${relayLabel}/default`,
        "--agent",
        holder,
        "--ttl",
        "1m",
      );
      expect(browserLease).toMatchObject({
        project_id: "matrix",
        resource_id: `browser-profile:${relayLabel}/default`,
        mode: "exclusive",
        holder_agent_id: holder,
      });
      invokeJson(
        home,
        workspace,
        token,
        "remote",
        "lease",
        "release",
        String(browserLease["lease_id"]),
        "--agent",
        holder,
        "--fencing-epoch",
        String(browserLease["fencing_epoch"]),
      );

      const conflictResource = `deploy-slot:matrix/${relayLabel}-conflict`;
      const held = invokeJson<Record<string, unknown>>(
        home,
        workspace,
        token,
        "remote",
        "lease",
        "acquire",
        conflictResource,
        "--mode",
        "exclusive",
        "--agent",
        holder,
      );
      const conflictMarker = join(root, "conflict-must-not-run");
      const denied = invoke(
        home,
        workspace,
        token,
        "run",
        "--resource",
        conflictResource,
        "--agent",
        contender,
        "--",
        process.execPath,
        "-e",
        "require('node:fs').writeFileSync(process.argv[1], 'ran')",
        conflictMarker,
      );
      expect(denied.exitCode).toBe(2);
      expect(JSON.parse(denied.stdout)).toMatchObject({error_code: "lease_conflict"});
      expect(existsSync(conflictMarker)).toBe(false);
      invokeJson(
        home,
        workspace,
        token,
        "remote",
        "lease",
        "release",
        String(held["lease_id"]),
        "--agent",
        holder,
        "--fencing-epoch",
        String(held["fencing_epoch"]),
      );

      const revokedResource = `server:matrix/${relayLabel}-revoked`;
      const readyMarker = join(root, "revoked-child-ready");
      const childScript = [
        "const fs=require('node:fs');",
        "const marker=process.argv[1];",
        "fs.writeFileSync(marker,'ready');",
        "process.on('SIGTERM',()=>{fs.appendFileSync(marker,':stopped');process.exit(24)});",
        "setTimeout(()=>process.exit(0),10000);",
      ].join("");
      const wrapper = spawn(
        process.execPath,
        [
          typescriptCli,
          ...normalizedArgv([
            "run",
            "--resource",
            revokedResource,
            "--mode",
            "exclusive",
            "--ttl",
            "4s",
            "--agent",
            holder,
            "--",
            process.execPath,
            "-e",
            childScript,
            readyMarker,
          ]),
        ],
        {
          cwd: workspace,
          env: clientEnvironment(home, token),
          stdio: ["ignore", "pipe", "pipe"],
        },
      );
      const wrapperStdout: string[] = [];
      const wrapperStderr: string[] = [];
      wrapper.stdout.setEncoding("utf8");
      wrapper.stderr.setEncoding("utf8");
      wrapper.stdout.on("data", (chunk: string) => wrapperStdout.push(chunk));
      wrapper.stderr.on("data", (chunk: string) => wrapperStderr.push(chunk));
      try {
        await waitForFile(readyMarker);
        const revokedLease = await waitForActiveLease(
          home,
          workspace,
          token,
          revokedResource,
        );
        const database = new Database(relay.databasePath);
        database
          .prepare(
            "UPDATE leases SET state = 'force_released', released_at = ? WHERE lease_id = ? AND state = 'active'",
          )
          .run(new Date().toISOString(), revokedLease["lease_id"]);
        database.close();
        const wrapperExit = await new Promise<{
          code: number | null;
          signal: NodeJS.Signals | null;
        }>((resolvePromise, reject) => {
          wrapper.once("error", reject);
          wrapper.once("exit", (code, signal) => resolvePromise({code, signal}));
        });

        expect(wrapperExit).toEqual({code: 1, signal: null});
        expect(wrapperStderr.join("")).toBe("");
        expect(JSON.parse(wrapperStdout.join(""))).toMatchObject({
          error_code: "guarded_lease_renewal_failed",
          error_source: "commons-cli",
        });
        expect(readFileSync(readyMarker, "utf8")).toBe("ready:stopped");
      } finally {
        if (wrapper.exitCode === null && wrapper.signalCode === null) wrapper.kill("SIGKILL");
      }

      const database = new Database(relay.databasePath, {readonly: true});
      const renewalCount = database
        .prepare(
          "SELECT COUNT(*) AS count FROM audit_events WHERE project_id = ? AND resource_id = ? AND event_type = 'lease.renewed'",
        )
        .get("matrix", successfulResource) as {count: number};
      expect(renewalCount.count).toBeGreaterThanOrEqual(1);
      expect(
        database
          .prepare(
            "SELECT state FROM leases WHERE project_id = ? AND resource_id = ? ORDER BY acquired_at DESC LIMIT 1",
          )
          .get("matrix", revokedResource),
      ).toEqual({state: "force_released"});
      expect(
        database
          .prepare(
            "SELECT COUNT(*) AS count FROM audit_events WHERE project_id = ? AND resource_id = ? AND event_type = 'lease.released'",
          )
          .get("matrix", revokedResource),
      ).toEqual({count: 0});
      expect(
        database
          .prepare("SELECT status FROM agents WHERE project_id = ? AND agent_id = ?")
          .get("matrix", holder),
      ).toEqual({status: "idle"});
      expect(
        database
          .prepare("SELECT status FROM agents WHERE project_id = ? AND agent_id = ?")
          .get("matrix", contender),
      ).toEqual({status: "idle"});
      expect(
        database
          .prepare(
            "SELECT body FROM messages WHERE project_id = ? AND body LIKE ? ORDER BY created_at DESC LIMIT 1",
          )
          .get("matrix", `GUARDED COMPLETED%${successfulResource}%`),
      ).toEqual(expect.objectContaining({body: expect.stringContaining("exit_code=0")}));
      expect(
        database
          .prepare(
            "SELECT body FROM messages WHERE project_id = ? AND body LIKE ? ORDER BY created_at DESC LIMIT 1",
          )
          .get("matrix", `GUARDED FAILED%${missingResource}%`),
      ).toEqual(expect.objectContaining({body: expect.stringContaining("exit_code=127")}));
      database.close();
    }, 30_000);
  }
});
