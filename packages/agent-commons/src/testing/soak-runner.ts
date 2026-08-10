import assert from "node:assert/strict";
import Database from "better-sqlite3";
import {spawn, type ChildProcess} from "node:child_process";
import {randomUUID} from "node:crypto";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {
  connect as connectSocket,
  createServer as createNetServer,
  type Server as NetServer,
  type Socket,
} from "node:net";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {performance} from "node:perf_hooks";
import {fileURLToPath} from "node:url";
import {createCommonsPaths, createEventCursorStore} from "../config/index.js";
import {RelayDenied} from "../contracts/index.js";
import {openRelayStore} from "../storage/index.js";
import {
  captureFileEvidence,
  captureRepositoryEvidence,
  type FileEvidence,
  type RepositoryEvidence,
} from "./evidence-identity.js";
import {describeSoakProcessExit} from "./soak-process-diagnostics.js";

interface RunningProcess {
  child: ChildProcess;
  stdout: () => string;
  stderr: () => string;
}

interface RunningRelay extends RunningProcess {
  url: string;
}

interface SubscriberSnapshot {
  event_id: number;
  reason: string;
  bodies: string[];
  rss_mib: number;
}

interface SubscriberProcess extends RunningProcess {
  connectionErrors: number;
  fatal: string | null;
  history: SubscriberSnapshot[];
  latest: SubscriberSnapshot | null;
  suspended: boolean;
}

interface ContentionReport {
  ok: true;
  worker: number;
  agent_id: string;
  messages: number;
  bodies: string[];
  task_operations: number;
  lease_operations: number;
}

interface ClockReport {
  backward_seconds: number;
  forward_seconds: number;
  first_epoch: number;
  successor_epoch: number;
  renewal_preserved_expiry: boolean;
  integrity: string;
}

interface SoakReport {
  schema_version: 2;
  generated_at: string;
  status: "running" | "passed" | "error";
  package_version: string;
  evidence: {
    repository?: RepositoryEvidence;
    runtime_artifacts?: {
      cli: FileEvidence;
      contention_worker: FileEvidence;
      subscriber_worker: FileEvidence;
    };
  };
  environment: {
    node: string;
    platform: NodeJS.Platform;
    architecture: string;
  };
  budgets: typeof budgets;
  root: string | null;
  scenarios: string[];
  measurements: Record<string, unknown>;
  error?: {name: string; message: string};
}

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const repositoryRoot = resolve(packageRoot, "../..");
const cliEntrypoint = join(packageRoot, "dist", "cli", "commons.js");
const subscriberEntrypoint = join(packageRoot, "dist", "testing", "soak-subscriber-worker.js");
const contentionEntrypoint = join(packageRoot, "dist", "testing", "soak-contention-worker.js");
const reportPath = resolve(
  process.env["COMMONS_SOAK_REPORT"]
    ?? join(repositoryRoot, ".cache", "soak", "m10-soak-report.json"),
);
const projectId = "m10-soak";
const subscriberId = "soak-reader-subscription";
const cycles = 12;
const mebibyte = 1024 * 1024;
const budgets = {
  duration_seconds: 180,
  subscriber_rss_mib: 512,
  relay_database_mib: 128,
  subscription_database_mib: 64,
  message_loss: 0,
  duplicate_events: 0,
} as const;

function packageVersion(): string {
  const value = JSON.parse(readFileSync(join(packageRoot, "package.json"), "utf8")) as {
    version?: unknown;
  };
  return String(value.version ?? "unknown");
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds));
}

function boundedAppend(current: string, chunk: Buffer | string): string {
  const combined = current + String(chunk);
  return combined.length <= 1_048_576 ? combined : combined.slice(-1_048_576);
}

function capture(child: ChildProcess): RunningProcess {
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout = boundedAppend(stdout, chunk);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr = boundedAppend(stderr, chunk);
  });
  return {child, stdout: () => stdout, stderr: () => stderr};
}

function safeEnvironment(home: string): NodeJS.ProcessEnv {
  const inherited = Object.fromEntries(
    ["PATH", "TMPDIR", "TMP", "TEMP", "LANG", "LC_ALL", "LC_CTYPE", "TZ"].flatMap((key) => {
      const value = process.env[key];
      return value === undefined ? [] : [[key, value]];
    }),
  );
  return {
    ...inherited,
    HOME: home,
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, "xdg-cache"),
    XDG_CONFIG_HOME: join(home, "xdg-config"),
    XDG_DATA_HOME: join(home, "xdg-data"),
    XDG_STATE_HOME: join(home, "xdg-state"),
  };
}

async function waitFor(
  label: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMilliseconds = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMilliseconds;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await delay(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForExit(child: ChildProcess, timeoutMilliseconds = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolveExit, rejectExit) => {
    const onExit = (): void => {
      clearTimeout(timer);
      resolveExit();
    };
    const timer = setTimeout(() => {
      child.off("exit", onExit);
      rejectExit(
        new Error(
          `process ${String(child.pid)} did not exit within ${String(timeoutMilliseconds)} ms`,
        ),
      );
    }, timeoutMilliseconds);
    child.once("exit", onExit);
    if (child.exitCode !== null || child.signalCode !== null) {
      child.off("exit", onExit);
      clearTimeout(timer);
      resolveExit();
    }
  });
}

async function stopProcess(
  processHandle: RunningProcess,
  signal: NodeJS.Signals = "SIGTERM",
): Promise<void> {
  const {child} = processHandle;
  if (child.exitCode !== null || child.signalCode !== null) return;
  child.kill(signal);
  try {
    await waitForExit(child);
  } catch {
    child.kill("SIGKILL");
    await waitForExit(child);
  }
}

async function reservePort(): Promise<number> {
  const server = createNetServer();
  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen({host: "127.0.0.1", port: 0}, () => resolveListen());
  });
  const address = server.address();
  await new Promise<void>((resolveClose, rejectClose) => {
    server.close((error) => error ? rejectClose(error) : resolveClose());
  });
  if (!address || typeof address === "string") throw new Error("failed to reserve a TCP port");
  return address.port;
}

async function startRelay(
  home: string,
  databasePath: string,
  port: number,
  token: string,
): Promise<RunningRelay> {
  const child = spawn(
    process.execPath,
    [
      cliEntrypoint,
      "relay",
      "serve",
      "--host",
      "127.0.0.1",
      "--port",
      String(port),
      "--db",
      databasePath,
    ],
    {
      cwd: home,
      env: {
        ...safeEnvironment(home),
        COMMONS_HOME: home,
        COMMONS_RELAY_TOKEN: token,
        COMMONS_CONSOLE_TOKEN: token,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const output = capture(child);
  const url = `http://127.0.0.1:${String(port)}`;
  try {
    await waitFor("Relay startup", async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        throw new Error(
          `Relay exited during startup (${describeSoakProcessExit(child)})\n`
          + `${output.stdout()}\n${output.stderr()}`,
        );
      }
      try {
        const response = await fetch(`${url}/health`, {signal: AbortSignal.timeout(250)});
        return response.ok;
      } catch {
        return false;
      }
    }, 15_000);
    return {...output, url};
  } catch (error: unknown) {
    await stopProcess(output).catch(() => undefined);
    throw error;
  }
}

class PartitionProxy {
  readonly server: NetServer;
  readonly sockets = new Set<Socket>();
  partitioned = false;
  partitionCount = 0;

  constructor(
    readonly targetPort: number,
    readonly listenPort: number,
  ) {
    this.server = createNetServer((client) => this.accept(client));
  }

  private track(socket: Socket): void {
    this.sockets.add(socket);
    socket.once("close", () => this.sockets.delete(socket));
  }

  private accept(client: Socket): void {
    this.track(client);
    if (this.partitioned) {
      client.destroy();
      return;
    }
    const upstream = connectSocket({host: "127.0.0.1", port: this.targetPort});
    this.track(upstream);
    const closePair = (): void => {
      client.destroy();
      upstream.destroy();
    };
    client.once("error", closePair);
    upstream.once("error", closePair);
    client.pipe(upstream);
    upstream.pipe(client);
  }

  async listen(): Promise<void> {
    await new Promise<void>((resolveListen, rejectListen) => {
      this.server.once("error", rejectListen);
      this.server.listen({host: "127.0.0.1", port: this.listenPort}, () => resolveListen());
    });
  }

  setPartitioned(value: boolean): void {
    if (this.partitioned === value) return;
    this.partitioned = value;
    if (value) {
      this.partitionCount += 1;
      for (const socket of this.sockets) socket.destroy();
    }
  }

  async close(): Promise<void> {
    this.partitioned = true;
    for (const socket of this.sockets) socket.destroy();
    if (!this.server.listening) return;
    await new Promise<void>((resolveClose, rejectClose) => {
      this.server.close((error) => error ? rejectClose(error) : resolveClose());
    });
  }
}

async function requestJson(
  url: string,
  token: string,
  path: string,
  init: RequestInit = {},
): Promise<Record<string, unknown>> {
  const response = await fetch(`${url}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-Commons-Project": projectId,
      ...(init.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${path} failed with ${response.status}: ${text}`);
  const value = JSON.parse(text) as unknown;
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${path} did not return a JSON object`);
  }
  return value as Record<string, unknown>;
}

async function registerAgent(
  relayUrl: string,
  token: string,
  handle: string,
  runtime: string,
): Promise<string> {
  const result = await requestJson(relayUrl, token, "/v1/agents/register", {
    method: "POST",
    body: JSON.stringify({
      project_id: projectId,
      runtime,
      user_name: "Soak",
      handle,
      workspace: "m10-soak",
      host: "soak-runner",
    }),
  });
  const agentId = result["agent_id"];
  if (typeof agentId !== "string" || !agentId) throw new Error("Relay registration returned no Agent id");
  return agentId;
}

async function sendDirectMessage(
  relayUrl: string,
  token: string,
  senderAgentId: string,
  recipientAgentId: string,
  body: string,
): Promise<string> {
  const result = await requestJson(relayUrl, token, "/v1/messages", {
    method: "POST",
    body: JSON.stringify({
      project_id: projectId,
      sender_agent_id: senderAgentId,
      recipient: recipientAgentId,
      message_type: "status",
      body,
    }),
  });
  const messageId = result["message_id"];
  if (typeof messageId !== "string" || !messageId) throw new Error("Relay message returned no id");
  return messageId;
}

async function startSubscriber(
  home: string,
  proxyUrl: string,
  token: string,
  agentId: string,
  globalEventHistory: number[],
): Promise<SubscriberProcess> {
  mkdirSync(home, {recursive: true});
  const child = spawn(process.execPath, [subscriberEntrypoint], {
    cwd: home,
    env: {
      ...safeEnvironment(home),
      COMMONS_SOAK_HOME: home,
      COMMONS_SOAK_REMOTE_URL: proxyUrl,
      COMMONS_SOAK_TOKEN: token,
      COMMONS_SOAK_PROJECT: projectId,
      COMMONS_SOAK_AGENT_ID: agentId,
      COMMONS_SOAK_SUBSCRIBER: subscriberId,
    },
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  const output = capture(child);
  const subscriber: SubscriberProcess = {
    ...output,
    connectionErrors: 0,
    fatal: null,
    history: [],
    latest: null,
    suspended: false,
  };
  child.on("message", (message: unknown) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return;
    const payload = message as Record<string, unknown>;
    if (payload["kind"] === "connection_error") {
      subscriber.connectionErrors += 1;
      return;
    }
    if (payload["kind"] === "error") {
      subscriber.fatal = String(payload["message"] ?? "subscriber worker failed");
      return;
    }
    if (payload["kind"] !== "snapshot") return;
    const eventId = Number(payload["event_id"]);
    const bodies = Array.isArray(payload["bodies"])
      ? payload["bodies"].filter((value): value is string => typeof value === "string")
      : [];
    const snapshot: SubscriberSnapshot = {
      event_id: eventId,
      reason: String(payload["reason"] ?? "unknown"),
      bodies,
      rss_mib: Number(payload["rss_mib"] ?? 0),
    };
    const previous = globalEventHistory.at(-1);
    if (previous !== undefined && eventId < previous) {
      subscriber.fatal = `subscription cursor regressed from ${String(previous)} to ${String(eventId)}`;
    }
    globalEventHistory.push(eventId);
    subscriber.history.push(snapshot);
    subscriber.latest = snapshot;
  });
  await waitFor("subscriber startup reconciliation", () => {
    if (subscriber.fatal) throw new Error(subscriber.fatal);
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(
        `subscriber exited during startup (${describeSoakProcessExit(child)})\n`
        + `${output.stdout()}\n${output.stderr()}`,
      );
    }
    return subscriber.latest !== null;
  }, 20_000);
  return subscriber;
}

async function stopSubscriber(
  subscriber: SubscriberProcess,
  signal: NodeJS.Signals,
): Promise<void> {
  if (subscriber.suspended && subscriber.child.pid) {
    process.kill(subscriber.child.pid, "SIGCONT");
    subscriber.suspended = false;
  }
  await stopProcess(subscriber, signal);
  if (signal === "SIGTERM" && subscriber.child.exitCode !== 0) {
    throw new Error(
      `subscriber did not stop cleanly (${describeSoakProcessExit(subscriber.child)})\n`
      + `${subscriber.stdout()}\n${subscriber.stderr()}`,
    );
  }
}

async function waitForBodies(
  subscriber: SubscriberProcess,
  expectedBodies: ReadonlySet<string>,
  timeoutMilliseconds = 30_000,
): Promise<void> {
  await waitFor("subscriber durable catch-up", () => {
    if (subscriber.fatal) throw new Error(subscriber.fatal);
    if (subscriber.child.exitCode !== null || subscriber.child.signalCode !== null) {
      throw new Error(
        `subscriber exited before catch-up (${describeSoakProcessExit(subscriber.child)})\n`
        + `${subscriber.stdout()}\n${subscriber.stderr()}`,
      );
    }
    const bodies = new Set(subscriber.latest?.bodies ?? []);
    return [...expectedBodies].every((body) => bodies.has(body));
  }, timeoutMilliseconds);
}

async function runContentionWorker(
  root: string,
  databasePath: string,
  recipientAgentId: string,
  worker: number,
  iterations: number,
): Promise<ContentionReport> {
  const home = join(root, `contention-worker-${String(worker)}`);
  mkdirSync(home, {recursive: true});
  const child = spawn(process.execPath, [contentionEntrypoint], {
    cwd: home,
    env: {
      ...safeEnvironment(home),
      COMMONS_SOAK_DATABASE: databasePath,
      COMMONS_SOAK_HOME: home,
      COMMONS_SOAK_PROJECT: projectId,
      COMMONS_SOAK_RECIPIENT: recipientAgentId,
      COMMONS_SOAK_WORKER: String(worker),
      COMMONS_SOAK_ITERATIONS: String(iterations),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const output = capture(child);
  try {
    await waitForExit(child, 60_000);
  } catch (error: unknown) {
    await stopProcess(output, "SIGKILL").catch(() => undefined);
    throw error;
  }
  if (child.exitCode !== 0) {
    throw new Error(
      `contention worker ${String(worker)} failed (${describeSoakProcessExit(child)})\n`
      + `${output.stdout()}\n${output.stderr()}`,
    );
  }
  return JSON.parse(output.stdout()) as ContentionReport;
}

function runClockJumpScenario(root: string): ClockReport {
  const home = join(root, "clock-home");
  let seconds = Date.parse("2026-08-09T08:00:00Z") / 1_000;
  let sequence = 900_000;
  const store = openRelayStore({
    paths: createCommonsPaths({COMMONS_HOME: home}),
    now: () => new Date(seconds * 1_000),
    nowSeconds: () => seconds,
    requireUserPrefix: false,
    makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
  });
  try {
    const firstAgent = "agent_0000000000090001";
    const secondAgent = "agent_0000000000090002";
    store.registerAgent({project_id: projectId, agent_id: firstAgent, runtime: "codex", handle: "clock-first"});
    store.registerAgent({project_id: projectId, agent_id: secondAgent, runtime: "claude-code", handle: "clock-second"});
    const initialSeconds = seconds;
    const first = store.acquireLease({
      project_id: projectId,
      resource_id: "deploy-slot:soak/clock",
      holder_agent_id: firstAgent,
      mode: "exclusive",
      ttl: "2m",
    });
    seconds = initialSeconds - 7_200;
    const renewed = store.renewLease(first.lease_id, {
      project_id: projectId,
      holder_agent_id: firstAgent,
      fencing_epoch: first.fencing_epoch,
      ttl: "1m",
    });
    assert.ok(
      renewed.expires_at >= first.expires_at,
      "a backward clock jump must not shorten an active lease",
    );
    assert.throws(
      () => store.acquireLease({
        project_id: projectId,
        resource_id: "deploy-slot:soak/clock",
        holder_agent_id: secondAgent,
        mode: "exclusive",
        ttl: "2m",
      }),
      (error: unknown) => error instanceof RelayDenied && error.code === "lease_conflict",
    );
    seconds = renewed.expires_at + 1;
    assert.equal(store.listLeases(projectId, true).length, 0);
    const successor = store.acquireLease({
      project_id: projectId,
      resource_id: "deploy-slot:soak/clock",
      holder_agent_id: secondAgent,
      mode: "exclusive",
      ttl: "2m",
    });
    assert.ok(successor.fencing_epoch > first.fencing_epoch);
    const forwardSeconds = seconds;
    seconds = initialSeconds - 7_200;
    assert.equal(store.listLeases(projectId, true).some((lease) => lease.lease_id === successor.lease_id), true);
    assert.throws(
      () => store.releaseLease(first.lease_id, firstAgent, projectId, first.fencing_epoch),
      (error: unknown) => error instanceof RelayDenied && error.code === "inactive_lease",
    );
    seconds = successor.expires_at + 1;
    assert.equal(store.listLeases(projectId, true).length, 0);
    return {
      backward_seconds: 7_200,
      forward_seconds: forwardSeconds - initialSeconds,
      first_epoch: first.fencing_epoch,
      successor_epoch: successor.fencing_epoch,
      renewal_preserved_expiry: renewed.expires_at >= first.expires_at,
      integrity: store.integrityCheck(),
    };
  } finally {
    store.close();
  }
}

function maximumProjectEventId(databasePath: string): number {
  const database = new Database(databasePath, {readonly: true});
  try {
    return Number(
      database
        .prepare("SELECT COALESCE(MAX(event_id), 0) FROM audit_events WHERE project_id = ?")
        .pluck()
        .get(projectId),
    );
  } finally {
    database.close();
  }
}

function verifyDatabases(
  relayDatabase: string,
  clientHome: string,
  readerAgentId: string,
  expectedBodies: ReadonlySet<string>,
): Record<string, unknown> {
  const relay = new Database(relayDatabase, {readonly: true});
  let relayIntegrity: string;
  let relayBodies: string[];
  let maximumAuditEventId: number;
  try {
    relayIntegrity = String(relay.pragma("integrity_check", {simple: true}));
    relayBodies = (
      relay
        .prepare(
          `SELECT body FROM messages
           WHERE project_id = ? AND recipient_agent_id = ?
           ORDER BY rowid`,
        )
        .all(projectId, readerAgentId) as Array<{body: string}>
    ).map((row) => row.body);
    maximumAuditEventId = Number(
      relay
        .prepare("SELECT COALESCE(MAX(event_id), 0) FROM audit_events WHERE project_id = ?")
        .pluck()
        .get(projectId),
    );
  } finally {
    relay.close();
  }

  const paths = createCommonsPaths({COMMONS_HOME: clientHome});
  const subscriptions = new Database(paths.remoteSubscriptionDatabase, {readonly: true});
  let subscriptionIntegrity: string;
  let eventCount: number;
  let distinctEventCount: number;
  let maximumSubscriptionEventId: number;
  let snapshotEventId: number;
  let snapshotBodies: string[];
  try {
    subscriptionIntegrity = String(subscriptions.pragma("integrity_check", {simple: true}));
    const events = subscriptions
      .prepare(
        `SELECT COUNT(*) AS count, COUNT(DISTINCT event_id) AS distinct_count,
                COALESCE(MAX(event_id), 0) AS maximum
         FROM subscription_events
         WHERE remote_name = 'default' AND project_id = ? AND subscriber_id = ?`,
      )
      .get(projectId, subscriberId) as {count: number; distinct_count: number; maximum: number};
    eventCount = Number(events.count);
    distinctEventCount = Number(events.distinct_count);
    maximumSubscriptionEventId = Number(events.maximum);
    const snapshot = subscriptions
      .prepare(
        `SELECT event_id, state FROM subscription_snapshots
         WHERE remote_name = 'default' AND project_id = ? AND subscriber_id = ?`,
      )
      .get(projectId, subscriberId) as {event_id: number; state: string} | undefined;
    if (!snapshot) throw new Error("subscription snapshot is missing");
    snapshotEventId = Number(snapshot.event_id);
    const state = JSON.parse(snapshot.state) as Record<string, unknown>;
    const inbox = state["inbox"] as Record<string, unknown> | undefined;
    const messages = Array.isArray(inbox?.["messages"]) ? inbox["messages"] : [];
    snapshotBodies = messages.flatMap((message) => {
      if (!message || typeof message !== "object" || Array.isArray(message)) return [];
      const body = (message as Record<string, unknown>)["body"];
      return typeof body === "string" ? [body] : [];
    });
  } finally {
    subscriptions.close();
  }

  const cursor = createEventCursorStore({paths}).get("default", projectId, subscriberId);
  const expected = [...expectedBodies].toSorted();
  const relaySet = [...new Set(relayBodies)].toSorted();
  const snapshotSet = [...new Set(snapshotBodies)].filter((body) => expectedBodies.has(body)).toSorted();
  const missingFromRelay = expected.filter((body) => !relaySet.includes(body));
  const missingFromSnapshot = expected.filter((body) => !snapshotSet.includes(body));
  const duplicateEvents = eventCount - distinctEventCount;
  assert.equal(relayIntegrity, "ok");
  assert.equal(subscriptionIntegrity, "ok");
  assert.deepEqual(missingFromRelay, []);
  assert.deepEqual(missingFromSnapshot, []);
  assert.equal(new Set(relayBodies).size, relayBodies.length, "Relay message bodies must be unique");
  assert.equal(duplicateEvents, budgets.duplicate_events);
  assert.equal(maximumSubscriptionEventId, maximumAuditEventId);
  assert.equal(snapshotEventId, maximumAuditEventId);
  assert.equal(cursor, maximumAuditEventId);
  return {
    relay_integrity: relayIntegrity,
    subscription_integrity: subscriptionIntegrity,
    expected_messages: expected.length,
    relay_messages: relayBodies.length,
    snapshot_messages: snapshotBodies.length,
    message_loss: missingFromRelay.length + missingFromSnapshot.length,
    subscription_events: eventCount,
    duplicate_events: duplicateEvents,
    maximum_event_id: maximumAuditEventId,
    cursor_event_id: cursor,
    snapshot_event_id: snapshotEventId,
    relay_database_mib: Math.round((statSync(relayDatabase).size / mebibyte) * 1000) / 1000,
    subscription_database_mib:
      Math.round((statSync(paths.remoteSubscriptionDatabase).size / mebibyte) * 1000) / 1000,
  };
}

function writeReport(report: SoakReport): void {
  mkdirSync(dirname(reportPath), {recursive: true});
  const temporary = `${reportPath}.${String(process.pid)}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(report, null, 2)}\n`, {encoding: "utf8", mode: 0o600});
  renameSync(temporary, reportPath);
}

async function main(): Promise<void> {
  assert.notEqual(process.platform, "win32", "M10.8 requires POSIX process suspension signals");
  for (const path of [cliEntrypoint, subscriberEntrypoint, contentionEntrypoint]) {
    assert.ok(existsSync(path), `soak entrypoint is missing: ${path}`);
  }
  const startedAt = performance.now();
  const root = mkdtempSync(join(tmpdir(), "commons-m10-soak-"));
  const relayHome = join(root, "relay-home");
  const clientHome = join(root, "client-home");
  mkdirSync(relayHome, {recursive: true});
  mkdirSync(clientHome, {recursive: true});
  const relayDatabase = join(relayHome, "relay", "soak.db");
  const token = `soak-${randomUUID()}`;
  const relayPort = await reservePort();
  const proxyPort = await reservePort();
  const proxy = new PartitionProxy(relayPort, proxyPort);
  const proxyUrl = `http://127.0.0.1:${String(proxyPort)}`;
  const report: SoakReport = {
    schema_version: 2,
    generated_at: new Date().toISOString(),
    status: "running",
    package_version: packageVersion(),
    evidence: {},
    environment: {node: process.version, platform: process.platform, architecture: process.arch},
    budgets,
    root,
    scenarios: [],
    measurements: {},
  };
  const relayRuns: RunningRelay[] = [];
  const subscriberRuns: SubscriberProcess[] = [];
  const eventHistory: number[] = [];
  const expectedBodies = new Set<string>();
  let relay: RunningRelay | null = null;
  let subscriber: SubscriberProcess | null = null;
  let succeeded = false;
  let primaryError: unknown = null;
  let relayRestarts = 0;
  let subscriberRestarts = 0;
  let sleepWakeCount = 0;
  let senderAgentId = "";
  let readerAgentId = "";

  const publish = async (body: string): Promise<void> => {
    expectedBodies.add(body);
    await sendDirectMessage(
      `http://127.0.0.1:${String(relayPort)}`,
      token,
      senderAgentId,
      readerAgentId,
      body,
    );
  };

  const restartRelay = async (signal: NodeJS.Signals): Promise<void> => {
    assert.ok(relay);
    await stopProcess(relay, signal);
    relay = null;
    await delay(150);
    relay = await startRelay(relayHome, relayDatabase, relayPort, token);
    relayRuns.push(relay);
    relayRestarts += 1;
  };

  try {
    report.evidence.repository = captureRepositoryEvidence(repositoryRoot);
    report.evidence.runtime_artifacts = {
      cli: captureFileEvidence(cliEntrypoint, repositoryRoot),
      contention_worker: captureFileEvidence(contentionEntrypoint, repositoryRoot),
      subscriber_worker: captureFileEvidence(subscriberEntrypoint, repositoryRoot),
    };
    relay = await startRelay(relayHome, relayDatabase, relayPort, token);
    relayRuns.push(relay);
    await proxy.listen();
    senderAgentId = await registerAgent(relay.url, token, "soak-sender", "codex");
    readerAgentId = await registerAgent(relay.url, token, "soak-reader", "claude-code");
    subscriber = await startSubscriber(clientHome, proxyUrl, token, readerAgentId, eventHistory);
    subscriberRuns.push(subscriber);

    for (let cycle = 0; cycle < cycles; cycle += 1) {
      await publish(`soak-cycle-${String(cycle).padStart(2, "0")}-a`);
      await publish(`soak-cycle-${String(cycle).padStart(2, "0")}-b`);
      await waitForBodies(subscriber, expectedBodies);

      if (cycle === 1) {
        await stopSubscriber(subscriber, "SIGTERM");
        subscriber = null;
        await publish("soak-graceful-subscriber-gap");
        subscriber = await startSubscriber(clientHome, proxyUrl, token, readerAgentId, eventHistory);
        subscriberRuns.push(subscriber);
        subscriberRestarts += 1;
        await waitForBodies(subscriber, expectedBodies);
      }

      if (cycle === 2 || cycle === 10) {
        proxy.setPartitioned(true);
        await delay(150);
        for (let index = 0; index < 3; index += 1) {
          await publish(`soak-partition-${String(cycle)}-${String(index)}`);
        }
        await delay(350);
        proxy.setPartitioned(false);
        await waitForBodies(subscriber, expectedBodies);
      }

      if (cycle === 3) {
        await restartRelay("SIGTERM");
        await publish("soak-graceful-relay-restart");
        await waitForBodies(subscriber, expectedBodies);
      }

      if (cycle === 4) {
        const workerCount = 4;
        const iterations = 15;
        for (let worker = 0; worker < workerCount; worker += 1) {
          for (let index = 0; index < iterations; index += 1) {
            expectedBodies.add(`soak-contention-${String(worker)}-${String(index).padStart(2, "0")}`);
          }
        }
        const workers = Array.from({length: workerCount}, async (_unused, worker) =>
          runContentionWorker(root, relayDatabase, readerAgentId, worker, iterations));
        const relayWrites = Array.from({length: 12}, async (_unused, index) =>
          publish(`soak-contention-http-${String(index).padStart(2, "0")}`));
        const [workerReports] = await Promise.all([
          Promise.all(workers),
          Promise.all(relayWrites),
        ]);
        assert.equal(workerReports.every((worker) => worker.ok), true);
        report.measurements["contention_workers"] = workerReports;
        await waitForBodies(subscriber, expectedBodies, 45_000);
      }

      if (cycle === 6) {
        assert.ok(subscriber.child.pid);
        process.kill(subscriber.child.pid, "SIGSTOP");
        subscriber.suspended = true;
        await delay(150);
        for (let index = 0; index < 3; index += 1) {
          await publish(`soak-suspend-${String(index)}`);
        }
        await delay(350);
        process.kill(subscriber.child.pid, "SIGCONT");
        subscriber.suspended = false;
        sleepWakeCount += 1;
        await waitForBodies(subscriber, expectedBodies);
      }

      if (cycle === 8) {
        await stopSubscriber(subscriber, "SIGKILL");
        subscriber = null;
        await publish("soak-crashed-subscriber-gap");
        subscriber = await startSubscriber(clientHome, proxyUrl, token, readerAgentId, eventHistory);
        subscriberRuns.push(subscriber);
        subscriberRestarts += 1;
        await waitForBodies(subscriber, expectedBodies);
      }

      if (cycle === 9) {
        await restartRelay("SIGKILL");
        await publish("soak-crashed-relay-restart");
        await waitForBodies(subscriber, expectedBodies);
      }
    }

    await publish("soak-final-marker");
    await waitForBodies(subscriber, expectedBodies);
    const expectedEventId = maximumProjectEventId(relayDatabase);
    await waitFor(
      "subscriber cursor to reach the final Relay event",
      () => (subscriber?.latest?.event_id ?? 0) >= expectedEventId,
      30_000,
    );

    const clock = runClockJumpScenario(root);
    report.measurements["clock"] = clock;
    await stopSubscriber(subscriber, "SIGTERM");
    subscriber = null;
    await stopProcess(relay, "SIGTERM");
    relay = null;
    await proxy.close();

    const databases = verifyDatabases(relayDatabase, clientHome, readerAgentId, expectedBodies);
    const maxSubscriberRss = Math.max(
      0,
      ...subscriberRuns.flatMap((run) => run.history.map((snapshot) => snapshot.rss_mib)),
    );
    const durationSeconds = (performance.now() - startedAt) / 1_000;
    const connectionErrors = subscriberRuns.reduce((total, run) => total + run.connectionErrors, 0);
    assert.ok(durationSeconds <= budgets.duration_seconds);
    assert.ok(maxSubscriberRss <= budgets.subscriber_rss_mib);
    assert.ok(Number(databases["relay_database_mib"]) <= budgets.relay_database_mib);
    assert.ok(Number(databases["subscription_database_mib"]) <= budgets.subscription_database_mib);
    assert.equal(databases["message_loss"], budgets.message_loss);
    assert.equal(databases["duplicate_events"], budgets.duplicate_events);
    assert.equal(eventHistory.every((value, index) => index === 0 || value >= eventHistory[index - 1]!), true);
    assert.equal(proxy.partitionCount, 2);
    assert.equal(relayRestarts, 2);
    assert.equal(subscriberRestarts, 2);
    assert.equal(sleepWakeCount, 1);
    report.scenarios = [
      "sustained-message-flow",
      "relay-graceful-restart",
      "relay-sigkill-restart",
      "subscriber-graceful-restart",
      "subscriber-sigkill-restart",
      "tcp-network-partition",
      "sqlite-multiprocess-contention",
      "clock-backward-forward-jumps",
      "subscriber-sigstop-sigcont",
    ];
    report.measurements = {
      ...report.measurements,
      cycles,
      duration_seconds: Math.round(durationSeconds * 1000) / 1000,
      expected_messages: expectedBodies.size,
      relay_restarts: relayRestarts,
      subscriber_restarts: subscriberRestarts,
      network_partitions: proxy.partitionCount,
      sleep_wake_cycles: sleepWakeCount,
      subscriber_connection_errors: connectionErrors,
      subscriber_snapshots: eventHistory.length,
      subscriber_max_rss_mib: maxSubscriberRss,
      databases,
    };
    report.status = "passed";
    report.root = null;
    succeeded = true;
  } catch (error: unknown) {
    primaryError = error;
    report.status = "error";
    report.error = {
      name: error instanceof Error ? error.name : "Error",
      message: error instanceof Error ? error.message : String(error),
    };
    process.exitCode = 1;
  } finally {
    const cleanupErrors: unknown[] = [];
    if (subscriber) {
      try {
        await stopSubscriber(subscriber, "SIGKILL");
      } catch (error: unknown) {
        cleanupErrors.push(error);
      }
    }
    if (relay) {
      try {
        await stopProcess(relay, "SIGKILL");
      } catch (error: unknown) {
        cleanupErrors.push(error);
      }
    }
    try {
      await proxy.close();
    } catch (error: unknown) {
      cleanupErrors.push(error);
    }
    if (cleanupErrors.length > 0 && primaryError === null) {
      report.status = "error";
      report.error = {name: "AggregateError", message: "soak cleanup failed"};
      report.root = root;
      process.exitCode = 1;
      succeeded = false;
    }
    if (succeeded) rmSync(root, {force: true, recursive: true});
    writeReport(report);
  }

  process.stdout.write(`${JSON.stringify({
    status: report.status,
    report: reportPath,
    root: report.root,
  }, null, 2)}\n`);
}

await main();
