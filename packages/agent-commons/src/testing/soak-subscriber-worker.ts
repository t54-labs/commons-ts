import {
  createRelayClient,
  runRemoteSubscription,
} from "../client/index.js";
import {
  createCommonsPaths,
  createEventCursorStore,
  createRemoteConfigStore,
} from "../config/index.js";
import {openRemoteSubscriptionStore} from "../storage/index.js";

type WorkerMessage = Record<string, unknown>;

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function send(message: WorkerMessage): void {
  if (process.send) process.send(message);
}

function inboxBodies(state: Record<string, unknown>): string[] {
  const inbox = state["inbox"];
  if (!inbox || typeof inbox !== "object" || Array.isArray(inbox)) return [];
  const messages = (inbox as Record<string, unknown>)["messages"];
  if (!Array.isArray(messages)) return [];
  return messages.flatMap((message) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) return [];
    const body = (message as Record<string, unknown>)["body"];
    return typeof body === "string" ? [body] : [];
  });
}

const home = requiredEnvironment("COMMONS_SOAK_HOME");
const url = requiredEnvironment("COMMONS_SOAK_REMOTE_URL");
const token = requiredEnvironment("COMMONS_SOAK_TOKEN");
const project = requiredEnvironment("COMMONS_SOAK_PROJECT");
const agentId = requiredEnvironment("COMMONS_SOAK_AGENT_ID");
const subscriber = requiredEnvironment("COMMONS_SOAK_SUBSCRIBER");
const paths = createCommonsPaths({COMMONS_HOME: home});
const config = createRemoteConfigStore({
  paths,
  environment: {COMMONS_SOAK_TOKEN: token},
});
config.add({
  name: "default",
  url,
  tokenEnv: "COMMONS_SOAK_TOKEN",
  project,
});
const client = createRelayClient({
  config,
  environment: {COMMONS_SOAK_TOKEN: token},
  eventStreamTimeoutMs: 5_000,
});
const store = openRemoteSubscriptionStore({paths});
const cursorStore = createEventCursorStore({paths});
const controller = new AbortController();
let stopping = false;

function stop(): void {
  if (stopping) return;
  stopping = true;
  controller.abort();
}

process.once("SIGINT", stop);
process.once("SIGTERM", stop);
process.once("disconnect", stop);

try {
  send({kind: "started", pid: process.pid});
  await runRemoteSubscription({
    client,
    cursorStore,
    store,
    subscriber,
    agentId,
    project,
    signal: controller.signal,
    retryDelaysMs: [25, 50, 100, 200],
    healthyStreamMinimumMs: 50,
    jitter: (milliseconds) => milliseconds,
    onConnectionError: (error) => {
      send({kind: "connection_error", code: error.code});
    },
    onReconciled: (snapshot) => {
      send({
        kind: "snapshot",
        event_id: snapshot.event_id,
        reason: snapshot.reason,
        bodies: inboxBodies(snapshot.state),
        rss_mib: Math.round((process.memoryUsage().rss / (1024 * 1024)) * 1000) / 1000,
      });
    },
  });
  send({kind: "stopped"});
} catch (error: unknown) {
  send({
    kind: "error",
    name: error instanceof Error ? error.name : "Error",
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
} finally {
  await client.close().catch(() => undefined);
  store.close();
  if (process.connected) process.disconnect();
}
