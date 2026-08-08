import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createRelayClient, type RelayClient} from "../src/client/index.js";
import {createCommonsPaths, createRemoteConfigStore} from "../src/config/index.js";
import {openRemoteSubscriptionStore, openRuntimeWakeStore} from "../src/storage/index.js";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");
const commonsDaemon = join(packageRoot, "dist", "cli", "commonsd.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];
const processes: ChildProcess[] = [];
const clients: RelayClient[] = [];
const backgroundPids: number[] = [];

function temporaryDirectory(label: string): string {
  const directory = mkdtempSync(join(tmpdir(), label));
  temporaryDirectories.push(directory);
  return directory;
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
  await new Promise<void>((resolvePromise, reject) =>
    server.close((error) => (error ? reject(error) : resolvePromise())),
  );
  return address.port;
}

function capture(child: ChildProcess): {stdout: () => string; stderr: () => string} {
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

async function stopChild(child: ChildProcess): Promise<{forced: boolean}> {
  if (child.exitCode !== null || child.signalCode !== null) return {forced: false};
  try {
    child.kill("SIGCONT");
  } catch {
    // The process was not suspended or already stopped.
  }
  child.kill("SIGTERM");
  const stopped = await Promise.race([
    new Promise<boolean>((resolvePromise) => child.once("exit", () => resolvePromise(true))),
    new Promise<boolean>((resolvePromise) => setTimeout(() => resolvePromise(false), 3_000)),
  ]);
  if (stopped) return {forced: false};
  child.kill("SIGKILL");
  await new Promise<void>((resolvePromise) => child.once("exit", () => resolvePromise()));
  return {forced: true};
}

async function waitFor(
  description: string,
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  throw new Error(`timed out waiting for ${description}`);
}

function startRelay(home: string, port: number, token: string): ChildProcess {
  const child = spawn(
    process.execPath,
    [commonsCli, "relay", "serve", "--host", "127.0.0.1", "--port", String(port)],
    {
      cwd: home,
      env: {...process.env, COMMONS_HOME: home, COMMONS_RELAY_TOKEN: token},
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  processes.push(child);
  return child;
}

function startDaemon(home: string, port: number, token: string): ChildProcess {
  const child = spawn(process.execPath, [commonsDaemon], {
    cwd: home,
    env: {
      ...process.env,
      COMMONS_HOME: home,
      COMMONS_DAEMON_PORT: String(port),
      COMMONS_RELAY_TOKEN: token,
      COMMONS_SUBSCRIBER_REFRESH_MS: "25",
      COMMONS_SUBSCRIBER_STREAM_TIMEOUT_MS: "500",
      COMMONS_RUNTIME_WAKE_POLL_MS: "25",
      COMMONS_RUNTIME_WAKE_CONCURRENCY: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  processes.push(child);
  return child;
}

function fakeCodexExecutable(root: string): string {
  const path = join(root, "fake-codex.cjs");
  writeFileSync(path, `#!/usr/bin/env node
const {appendFileSync, readFileSync} = require("node:fs");
const {join} = require("node:path");
const stdin = readFileSync(0, "utf8");
appendFileSync(
  join(process.env.COMMONS_HOME, "wake-invocations.jsonl"),
  JSON.stringify({argv: process.argv.slice(2), stdin}) + "\\n",
  "utf8",
);
process.stdout.write(JSON.stringify({type: "turn.completed"}) + "\\n");
`, {encoding: "utf8", mode: 0o700});
  chmodSync(path, 0o700);
  return path;
}

function wakeInvocations(home: string): Array<{argv: string[]; stdin: string}> {
  const path = join(home, "wake-invocations.jsonl");
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as {argv: string[]; stdin: string});
}

function fetchSubscriptionStatus(home: string, url: string): Promise<Response> {
  const token = readFileSync(join(home, "commonsd.token"), "utf8").trim();
  return fetch(`${url}/subscriptions`, {
    headers: {Authorization: `Bearer ${token}`},
    signal: AbortSignal.timeout(250),
  });
}

function invokeJsonProcess(
  home: string,
  daemonPort: number,
  token: string,
  ...argv: string[]
) {
  return spawnSync(process.execPath, [commonsCli, ...argv, "--json"], {
    cwd: home,
    encoding: "utf8",
    env: {
      ...process.env,
      COMMONS_HOME: home,
      COMMONS_DAEMON_PORT: String(daemonPort),
      COMMONS_RELAY_TOKEN: token,
      COMMONS_SUBSCRIBER_REFRESH_MS: "25",
      COMMONS_SUBSCRIBER_STREAM_TIMEOUT_MS: "60000",
    },
    timeout: 10_000,
  });
}

function invokeJson(
  home: string,
  daemonPort: number,
  token: string,
  ...argv: string[]
): Record<string, unknown> {
  const result = invokeJsonProcess(home, daemonPort, token, ...argv);
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`CLI failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`);
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function invokeJsonFailure(
  home: string,
  daemonPort: number,
  token: string,
  ...argv: string[]
): Record<string, unknown> {
  const result = invokeJsonProcess(home, daemonPort, token, ...argv);
  if (result.error) throw result.error;
  expect(result.status).toBe(1);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

function invokePythonJson(home: string, daemonPort: number, ...argv: string[]): Record<string, unknown> {
  if (!pythonCli) throw new Error("COMMONS_PYTHON_CLI is required");
  const result = spawnSync(pythonCli, [...argv, "--json"], {
    cwd: home,
    encoding: "utf8",
    env: {
      ...process.env,
      COMMONS_HOME: home,
      COMMONS_DAEMON_PORT: String(daemonPort),
      COMMONS_DAEMON_START_TIMEOUT: "3",
    },
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Python CLI failed (${String(result.status)}): ${result.stdout}\n${result.stderr}`);
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

async function waitForListening(
  child: ChildProcess,
  output: ReturnType<typeof capture>,
  marker: string,
): Promise<void> {
  await waitFor(marker, () => {
    if (output.stdout().includes(marker)) return true;
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `process exited before ${marker}: ${output.stdout()}\n${output.stderr()}`,
      );
    }
    return false;
  });
}

function snapshotContains(home: string, body: string): boolean {
  const paths = createCommonsPaths({COMMONS_HOME: home});
  const store = openRemoteSubscriptionStore({paths});
  try {
    const snapshot = store.getSnapshot({
      remote: "default",
      project: "fixture",
      subscriber: "agent_reader",
    });
    const inbox = snapshot?.state["inbox"] as
      | {messages?: Array<Record<string, unknown>>}
      | undefined;
    return Boolean(inbox?.messages?.some((message) => message["body"] === body));
  } finally {
    store.close();
  }
}

function snapshotReconciledAt(home: string): string | null {
  const paths = createCommonsPaths({COMMONS_HOME: home});
  const store = openRemoteSubscriptionStore({paths});
  try {
    return store.getSnapshot({
      remote: "default",
      project: "fixture",
      subscriber: "agent_reader",
    })?.reconciled_at ?? null;
  } finally {
    store.close();
  }
}

function messageEventCount(home: string): number {
  const paths = createCommonsPaths({COMMONS_HOME: home});
  const store = openRemoteSubscriptionStore({paths});
  try {
    return store
      .listEvents({remote: "default", project: "fixture", subscriber: "agent_reader"})
      .filter((record) => record.event.event_type === "message.sent").length;
  } finally {
    store.close();
  }
}

function subscriptionEvidenceCaughtUp(home: string, expectedMessageEvents: number): boolean {
  const paths = createCommonsPaths({COMMONS_HOME: home});
  const store = openRemoteSubscriptionStore({paths});
  try {
    const scope = {remote: "default", project: "fixture", subscriber: "agent_reader"};
    const events = store.listEvents(scope);
    const messageEvents = events.filter((record) => record.event.event_type === "message.sent");
    const snapshot = store.getSnapshot(scope);
    return (
      messageEvents.length === expectedMessageEvents &&
      snapshot?.event_id === events.at(-1)?.event.event_id
    );
  } finally {
    store.close();
  }
}

function runtimeWakeStates(home: string): string[] {
  const paths = createCommonsPaths({COMMONS_HOME: home});
  const store = openRuntimeWakeStore({paths});
  try {
    return store.listNotifications({
      remote: "default",
      project: "fixture",
      subscriber: "agent_reader",
    }).map((notification) => notification.state);
  } finally {
    store.close();
  }
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.close()));
  for (const child of processes.splice(0)) await stopChild(child);
  for (const pid of backgroundPids.splice(0)) {
    try {
      process.kill(pid, "SIGTERM");
    } catch {
      continue;
    }
    await waitFor(
      `background daemon ${String(pid)} cleanup`,
      () => {
        try {
          process.kill(pid, 0);
          return false;
        } catch {
          return true;
        }
      },
      3_000,
    ).catch(() => {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // The daemon exited between probes.
      }
    });
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("supervised daemon remote subscription", () => {
  it.skipIf(!pythonCli || process.platform === "win32")(
    "safely replaces a healthy Python daemon through the product subscription command",
    async () => {
      const root = temporaryDirectory("commons-daemon-subscription-upgrade-");
      const relayHome = join(root, "relay-home");
      const clientHome = join(root, "client-home");
      mkdirSync(relayHome, {recursive: true});
      mkdirSync(clientHome, {recursive: true});
      const relayPort = await reservePort();
      const daemonPort = await reservePort();
      const relayUrl = `http://127.0.0.1:${String(relayPort)}`;
      const daemonUrl = `http://127.0.0.1:${String(daemonPort)}`;
      const token = "subscription-upgrade-secret";

      const relay = startRelay(relayHome, relayPort, token);
      const relayOutput = capture(relay);
      await waitForListening(relay, relayOutput, "commons relay listening");
      const paths = createCommonsPaths({COMMONS_HOME: clientHome});
      const config = createRemoteConfigStore({
        paths,
        environment: {COMMONS_RELAY_TOKEN: token},
      });
      config.add({name: "default", url: relayUrl, project: "fixture"});
      const client = createRelayClient({config, environment: {}});
      clients.push(client);
      const reader = await client.registerAgent({
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-upgrade-reader",
      });

      const legacy = invokePythonJson(clientHome, daemonPort, "daemon", "start");
      backgroundPids.push(Number(legacy["pid"]));
      const added = invokeJson(
        clientHome,
        daemonPort,
        token,
        "remote",
        "subscribe",
        "add",
        "--agent",
        String(reader["agent_id"]),
      );
      expect(added).toMatchObject({
        ok: true,
        replaced_legacy_daemon: true,
        previous_daemon: {pid: legacy["pid"], already_running: true},
        stopped: {ok: true, stopped: true, pid: legacy["pid"]},
        daemon: {ok: true, pid: expect.any(Number)},
        subscriptions: {ok: true},
      });
      const replacement = added["daemon"] as Record<string, unknown>;
      expect(replacement["pid"]).not.toBe(legacy["pid"]);
      backgroundPids.push(Number(replacement["pid"]));
      await waitFor("replacement subscription worker", async () => {
        const response = await fetchSubscriptionStatus(clientHome, daemonUrl);
        if (!response.ok) return false;
        const status = (await response.json()) as {configured?: unknown; workers?: unknown[]};
        return status.configured === 1 && status.workers?.length === 1;
      });
      const stopped = invokeJson(clientHome, daemonPort, token, "daemon", "stop");
      expect(stopped).toMatchObject({ok: true, stopped: true, pid: replacement["pid"]});
      expect(stopped["killed"]).not.toBe(true);
    },
    25_000,
  );

  it("registers a target through the CLI and starts commonsd for a fresh user", async () => {
    const root = temporaryDirectory("commons-daemon-subscription-cli-");
    const relayHome = join(root, "relay-home");
    const clientHome = join(root, "client-home");
    mkdirSync(relayHome, {recursive: true});
    mkdirSync(clientHome, {recursive: true});
    const relayPort = await reservePort();
    const daemonPort = await reservePort();
    const relayUrl = `http://127.0.0.1:${String(relayPort)}`;
    const daemonUrl = `http://127.0.0.1:${String(daemonPort)}`;
    const token = "subscription-cli-secret";

    const relay = startRelay(relayHome, relayPort, token);
    const relayOutput = capture(relay);
    await waitForListening(relay, relayOutput, "commons relay listening");
    const paths = createCommonsPaths({COMMONS_HOME: clientHome});
    const config = createRemoteConfigStore({
      paths,
      environment: {COMMONS_RELAY_TOKEN: token},
    });
    config.add({name: "default", url: relayUrl, project: "fixture"});
    const client = createRelayClient({config, environment: {}});
    clients.push(client);
    const reader = await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-cli-reader",
    });

    const added = invokeJson(
      clientHome,
      daemonPort,
      token,
      "remote",
      "subscribe",
      "add",
      "--agent",
      String(reader["agent_id"]),
    );
    expect(added).toMatchObject({ok: true, target: {agent_id: reader["agent_id"]}});
    const daemon = added["daemon"] as Record<string, unknown>;
    expect(daemon["already_running"]).not.toBe(true);
    expect(daemon["pid"]).toEqual(expect.any(Number));
    backgroundPids.push(Number(daemon["pid"]));
    await waitFor("CLI-started subscriber", async () => {
      const response = await fetchSubscriptionStatus(clientHome, daemonUrl);
      if (!response.ok) return false;
      const status = (await response.json()) as {running?: unknown};
      return status.running === 1;
    });
    expect(
      invokeJson(clientHome, daemonPort, token, "remote", "subscribe", "status"),
    ).toMatchObject({
      ok: true,
      subscriptions: {configured: 1, workers: [{agent_id: reader["agent_id"]}]},
    });
    const stopped = invokeJson(clientHome, daemonPort, token, "daemon", "stop");
    expect(stopped).toMatchObject({
      ok: true,
      stopped: true,
      pid: daemon["pid"],
    });
    expect(stopped["killed"]).not.toBe(true);
    const trackedPid = backgroundPids.indexOf(Number(daemon["pid"]));
    if (trackedPid >= 0) backgroundPids.splice(trackedPid, 1);
  }, 20_000);

  it.skipIf(process.platform === "win32")(
    "delivers opt-in automatic wake and recovers messages received while stopped",
    async () => {
      const root = temporaryDirectory("commons-daemon-runtime-wake-");
      const relayHome = join(root, "relay-home");
      const clientHome = join(root, "client-home");
      mkdirSync(relayHome, {recursive: true});
      mkdirSync(clientHome, {recursive: true});
      const relayPort = await reservePort();
      const daemonPort = await reservePort();
      const relayUrl = `http://127.0.0.1:${String(relayPort)}`;
      const token = "runtime-wake-process-secret";
      const executable = fakeCodexExecutable(root);

      const relay = startRelay(relayHome, relayPort, token);
      const relayOutput = capture(relay);
      await waitForListening(relay, relayOutput, "commons relay listening");
      const paths = createCommonsPaths({COMMONS_HOME: clientHome});
      const config = createRemoteConfigStore({
        paths,
        environment: {COMMONS_RELAY_TOKEN: token},
      });
      config.add({name: "default", url: relayUrl, project: "fixture"});
      const client = createRelayClient({config, environment: {}});
      clients.push(client);
      const sender = await client.registerAgent({
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-runtime-wake-sender",
      });
      const reader = await client.registerAgent({
        runtime: "codex",
        user_name: "Sergio",
        handle: "sergio-runtime-wake-reader",
      });
      const wakes = openRuntimeWakeStore({paths});
      wakes.upsertTarget({
        remote: "default",
        project: "fixture",
        subscriber: "agent_reader",
        agent_id: String(reader["agent_id"]),
        runtime: "codex",
        mode: "new_run",
        executable,
        workspace: clientHome,
        timeout_seconds: 30,
      });
      wakes.close();

      let daemon = startDaemon(clientHome, daemonPort, token);
      let daemonOutput = capture(daemon);
      await waitForListening(daemon, daemonOutput, "commonsd listening");
      expect(invokeJson(
        clientHome,
        daemonPort,
        token,
        "remote",
        "subscribe",
        "add",
        "--remote",
        "default",
        "--project",
        "fixture",
        "--agent",
        String(reader["agent_id"]),
        "--subscriber",
        "agent_reader",
      )).toMatchObject({
        ok: true,
        wake_target: {mode: "new_run", executable},
      });

      const firstBody = "REMOTE_BODY_MUST_NOT_REACH_RUNTIME";
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: firstBody,
      });
      await waitFor("first automatic runtime wake", () => wakeInvocations(clientHome).length === 1);
      await waitFor("first delivered wake notification", () => {
        const states = runtimeWakeStates(clientHome);
        return states.length === 1 && states[0] === "delivered";
      });
      const first = wakeInvocations(clientHome)[0]!;
      expect(first.argv).toEqual(expect.arrayContaining([
        "exec",
        "--json",
        "--sandbox",
        "read-only",
      ]));
      expect(first.stdin).toContain("Commons has durable coordination updates");
      expect(first.stdin).not.toContain(firstBody);
      const daemonUrl = `http://127.0.0.1:${String(daemonPort)}`;
      const wakeStatus = (await (await fetchSubscriptionStatus(clientHome, daemonUrl)).json()) as {
        runtime_wake?: Record<string, unknown>;
      };
      expect(wakeStatus.runtime_wake).toMatchObject({
        ready: true,
        configured: 1,
        automatic: 1,
        workers: [expect.objectContaining({deliveries: 1, last_outcome: "delivered"})],
      });

      expect(await stopChild(daemon)).toEqual({forced: false});
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "while automatic wake daemon is stopped",
      });
      daemon = startDaemon(clientHome, daemonPort, token);
      daemonOutput = capture(daemon);
      await waitForListening(daemon, daemonOutput, "commonsd listening");
      await waitFor("automatic runtime wake after daemon restart", () =>
        wakeInvocations(clientHome).length === 2,
      );
      await waitFor("restarted delivered wake notifications", () => {
        const states = runtimeWakeStates(clientHome);
        return states.length === 2 && states.every((state) => state === "delivered");
      });
      expect(await stopChild(daemon)).toEqual({forced: false});
    },
    35_000,
  );

  it.skipIf(process.platform === "win32")(
    "recovers a stale activation only after the subscription registry commit",
    async () => {
      const root = temporaryDirectory("commons-daemon-activation-recovery-");
      const relayHome = join(root, "relay-home");
      const clientHome = join(root, "client-home");
      mkdirSync(relayHome, {recursive: true});
      mkdirSync(clientHome, {recursive: true});
      const relayPort = await reservePort();
      const daemonPort = await reservePort();
      const relayUrl = `http://127.0.0.1:${String(relayPort)}`;
      const token = "activation-recovery-process-secret";
      const executable = fakeCodexExecutable(root);

      const relay = startRelay(relayHome, relayPort, token);
      const relayOutput = capture(relay);
      await waitForListening(relay, relayOutput, "commons relay listening");
      const paths = createCommonsPaths({COMMONS_HOME: clientHome});
      const config = createRemoteConfigStore({
        paths,
        environment: {COMMONS_RELAY_TOKEN: token},
      });
      config.add({name: "default", url: relayUrl, project: "fixture"});
      const client = createRelayClient({config, environment: {}});
      clients.push(client);
      const sender = await client.registerAgent({
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-activation-sender",
      });
      const reader = await client.registerAgent({
        runtime: "codex",
        user_name: "Sergio",
        handle: "sergio-activation-reader",
      });
      const scope = {
        remote: "default",
        project: "fixture",
        subscriber: "agent_reader",
      } as const;
      const wakes = openRuntimeWakeStore({
        paths,
        now: () => new Date("2020-01-01T00:00:00Z"),
      });
      wakes.beginActivation({...scope, agent_id: String(reader["agent_id"])});
      wakes.upsertTarget({
        ...scope,
        agent_id: String(reader["agent_id"]),
        runtime: "codex",
        mode: "new_run",
        executable,
        workspace: clientHome,
        timeout_seconds: 30,
      });
      wakes.close();
      const subscriptions = openRemoteSubscriptionStore({paths});
      subscriptions.upsertTarget({
        ...scope,
        agent_id: String(reader["agent_id"]),
        enabled: false,
      });
      const committed = subscriptions.upsertTarget({
        ...scope,
        agent_id: String(reader["agent_id"]),
        enabled: true,
      });
      expect(committed.updated_at > "2020-01-01T00:00:00Z").toBe(true);
      subscriptions.close();
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "activation recovery body must stay behind the Relay API",
      });

      const daemon = startDaemon(clientHome, daemonPort, token);
      const daemonOutput = capture(daemon);
      await waitForListening(daemon, daemonOutput, "commonsd listening");
      await waitFor("automatic wake after activation recovery", () =>
        wakeInvocations(clientHome).length === 1);
      await waitFor("activation recovery delivery", () => {
        const states = runtimeWakeStates(clientHome);
        return states.length === 1 && states[0] === "delivered";
      });
      const inspection = openRuntimeWakeStore({paths});
      try {
        expect(inspection.getActivation(scope)).toBeNull();
      } finally {
        inspection.close();
      }
      const status = await fetchSubscriptionStatus(
        clientHome,
        `http://127.0.0.1:${String(daemonPort)}`,
      );
      expect(status.status).toBe(200);
      expect(await status.json()).toMatchObject({
        ready: true,
        runtime_wake: {activating: 0, stale_activations: 0, degraded: 0},
      });
      expect(await stopChild(daemon)).toEqual({forced: false});
    },
    25_000,
  );

  it.skipIf(process.platform === "win32")(
    "recovers across Relay restart, daemon suspension, and daemon restart",
    async () => {
      const root = temporaryDirectory("commons-daemon-subscription-process-");
      const relayHome = join(root, "relay-home");
      const clientHome = join(root, "client-home");
      mkdirSync(relayHome, {recursive: true});
      mkdirSync(clientHome, {recursive: true});
      const relayPort = await reservePort();
      const daemonPort = await reservePort();
      const relayUrl = `http://127.0.0.1:${String(relayPort)}`;
      const daemonUrl = `http://127.0.0.1:${String(daemonPort)}`;
      const token = "subscription-process-secret";

      let relay = startRelay(relayHome, relayPort, token);
      let relayOutput = capture(relay);
      await waitForListening(relay, relayOutput, "commons relay listening");

      const paths = createCommonsPaths({COMMONS_HOME: clientHome});
      const config = createRemoteConfigStore({
        paths,
        environment: {COMMONS_RELAY_TOKEN: token},
      });
      config.add({name: "default", url: relayUrl, project: "fixture"});
      const client = createRelayClient({config, environment: {}, eventStreamTimeoutMs: 1_000});
      clients.push(client);
      const sender = await client.registerAgent({
        runtime: "codex",
        user_name: "Sergio",
        handle: "sergio-process-sender",
      });
      const reader = await client.registerAgent({
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-process-reader",
      });
      let daemon = startDaemon(clientHome, daemonPort, token);
      let daemonOutput = capture(daemon);
      await waitForListening(daemon, daemonOutput, "commonsd listening");
      const emptyStatus = (await (await fetchSubscriptionStatus(clientHome, daemonUrl)).json()) as {
        configured?: unknown;
      };
      expect(emptyStatus.configured).toBe(0);
      expect(
        invokeJson(
          clientHome,
          daemonPort,
          token,
          "remote",
          "subscribe",
          "add",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--agent",
          String(reader["agent_id"]),
          "--subscriber",
          "agent_reader",
        ),
      ).toMatchObject({
        ok: true,
        target: {subscriber: "agent_reader", agent_id: reader["agent_id"]},
        daemon: {ok: true, already_running: true},
      });
      expect(
        invokeJson(clientHome, daemonPort, token, "remote", "subscribe", "list"),
      ).toMatchObject({count: 1, targets: [{subscriber: "agent_reader"}]});
      await waitFor("initial subscription reconciliation", async () => {
        const response = await fetchSubscriptionStatus(clientHome, daemonUrl);
        if (!response.ok) return false;
        const status = (await response.json()) as {running?: unknown};
        return status.running === 1;
      });
      const initialReconciliation = snapshotReconciledAt(clientHome);
      expect(initialReconciliation).not.toBeNull();
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 1_100));
      expect(
        invokeJson(
          clientHome,
          daemonPort,
          token,
          "remote",
          "subscribe",
          "add",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--agent",
          String(reader["agent_id"]),
          "--subscriber",
          "agent_reader",
        ),
      ).toMatchObject({ok: true, target: {enabled: true}});
      await waitFor("same-target add startup reconciliation", () => {
        const reconciledAt = snapshotReconciledAt(clientHome);
        return reconciledAt !== null && reconciledAt !== initialReconciliation;
      });
      const publicReadiness = await fetch(`${daemonUrl}/ready`);
      expect(publicReadiness.status).toBe(200);
      const publicReadinessBody = await publicReadiness.text();
      expect(JSON.parse(publicReadinessBody)).toEqual({
        ok: true,
        pid: daemon.pid,
        ready: true,
        subscriptions: {configured: 1, running: 1, reconnecting: 0, degraded: 0},
        runtime_wake: {
          configured: 1,
          automatic: 0,
          running: 0,
          waiting_next_turn: 0,
          activating: 0,
          degraded: 0,
        },
      });
      for (const privateValue of [
        "default",
        "fixture",
        "agent_reader",
        String(reader["agent_id"]),
      ]) {
        expect(publicReadinessBody).not.toContain(privateValue);
      }

      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "before Relay restart",
      });
      await waitFor("message before Relay restart", () =>
        snapshotContains(clientHome, "before Relay restart"),
      );

      expect(await stopChild(relay)).toEqual({forced: false});
      expect(relay.exitCode).toBe(0);
      relay = startRelay(relayHome, relayPort, token);
      relayOutput = capture(relay);
      await waitForListening(relay, relayOutput, "commons relay listening");
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "after Relay restart",
      });
      await waitFor("message after Relay restart", () =>
        snapshotContains(clientHome, "after Relay restart"),
      );

      if (!daemon.pid) throw new Error("daemon process has no pid");
      process.kill(daemon.pid, "SIGSTOP");
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "during machine suspension",
      });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 750));
      process.kill(daemon.pid, "SIGCONT");
      await waitFor("message after daemon resume", () =>
        snapshotContains(clientHome, "during machine suspension"),
      );

      expect(await stopChild(daemon)).toEqual({forced: false});
      expect(daemon.exitCode).toBe(0);
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "while daemon stopped",
      });
      daemon = startDaemon(clientHome, daemonPort, token);
      daemonOutput = capture(daemon);
      await waitForListening(daemon, daemonOutput, "commonsd listening");
      await waitFor("message after daemon restart", () =>
        snapshotContains(clientHome, "while daemon stopped"),
      );
      await waitFor("event replay after daemon restart", () => messageEventCount(clientHome) === 4);
      await waitFor("subscription evidence after daemon restart", () =>
        subscriptionEvidenceCaughtUp(clientHome, 4),
      );
      await waitFor("durable runtime wake queue after daemon restart", () =>
        runtimeWakeStates(clientHome).filter((state) => state === "pending").length === 4,
      );

      const evidenceStore = openRemoteSubscriptionStore({paths});
      try {
        const scope = {remote: "default", project: "fixture", subscriber: "agent_reader"};
        const events = evidenceStore.listEvents(scope);
        const snapshot = evidenceStore.getSnapshot(scope);
        expect(events.filter((record) => record.event.event_type === "message.sent")).toHaveLength(4);
        expect(snapshot?.event_id).toBe(events.at(-1)?.event.event_id);
      } finally {
        evidenceStore.close();
      }
      expect(
        invokeJson(
          clientHome,
          daemonPort,
          token,
          "remote",
          "subscribe",
          "remove",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--subscriber",
          "agent_reader",
        ),
      ).toMatchObject({ok: true, removed: true});
      await waitFor("runtime wake queue cleared after subscription removal", () => {
        const states = runtimeWakeStates(clientHome);
        return states.length === 4 && states.every((state) => state === "cleared");
      });
      const replacement = await client.registerAgent({
        runtime: "codex",
        user_name: "Sergio",
        handle: "sergio-process-replacement",
      });
      expect(
        invokeJsonFailure(
          clientHome,
          daemonPort,
          token,
          "remote",
          "subscribe",
          "add",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--agent",
          String(replacement["agent_id"]),
          "--subscriber",
          "agent_reader",
        ),
      ).toMatchObject({error_code: "remote_subscription_subscriber_rebound"});
      const compensatedSubscriptions = openRemoteSubscriptionStore({paths});
      try {
        expect(compensatedSubscriptions.getTarget({
          remote: "default",
          project: "fixture",
          subscriber: "agent_reader",
        })).toBeNull();
      } finally {
        compensatedSubscriptions.close();
      }
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        body: "after subscription removal",
      });
      await waitFor("dynamic subscription removal", async () => {
        const response = await fetchSubscriptionStatus(clientHome, daemonUrl);
        if (!response.ok) return false;
        const status = (await response.json()) as {
          configured?: unknown;
          workers?: unknown[];
        };
        return status.configured === 0 && status.workers?.length === 0;
      });
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 250));
      expect(runtimeWakeStates(clientHome)).toEqual([
        "cleared",
        "cleared",
        "cleared",
        "cleared",
      ]);
      expect(
        invokeJson(clientHome, daemonPort, token, "remote", "subscribe", "status"),
      ).toMatchObject({ok: true, subscriptions: {configured: 0, workers: []}});
      expect(
        invokeJson(
          clientHome,
          daemonPort,
          token,
          "remote",
          "subscribe",
          "add",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--agent",
          String(reader["agent_id"]),
          "--subscriber",
          "agent_reader",
        ),
      ).toMatchObject({
        ok: true,
        target: {subscriber: "agent_reader"},
        wake_target: {mode: "next_turn", enabled: true},
      });
      await waitFor("restored subscription wake queue", () => {
        const states = runtimeWakeStates(clientHome);
        return states.length === 5 && states.every((state) => state === "pending");
      });
      expect(
        invokeJson(
          clientHome,
          daemonPort,
          token,
          "remote",
          "subscribe",
          "remove",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--subscriber",
          "agent_reader",
        ),
      ).toMatchObject({ok: true, removed: true, wake_removed: true});
      expect(await stopChild(daemon)).toEqual({forced: false});
      expect(daemon.exitCode).toBe(0);
    },
    45_000,
  );
});
