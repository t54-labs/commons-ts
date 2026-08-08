import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createCommonsPaths} from "../../../packages/agent-commons/dist/config/index.js";
import {createRelayServer} from "../../../packages/agent-commons/dist/relay/index.js";
import {openRelayStore} from "../../../packages/agent-commons/dist/storage/index.js";
import {
  CONSOLE_E2E_ACCESS_TOKEN,
  CONSOLE_E2E_RELAY_TOKEN,
  seedConsoleFixture,
} from "../../../packages/agent-commons/dist/testing/console-fixture.js";

const fixtureRoot = mkdtempSync(join(tmpdir(), "commons-console-e2e-"));
const paths = createCommonsPaths({COMMONS_HOME: join(fixtureRoot, "home")});
const store = openRelayStore({paths});
seedConsoleFixture(store);
const server = createRelayServer({
  paths,
  store,
  token: CONSOLE_E2E_RELAY_TOKEN,
  consoleToken: CONSOLE_E2E_ACCESS_TOKEN,
  workspaceName: "T54 Agent Workspace",
  eventPollIntervalMs: 100,
  eventStreamLifetimeMs: 25_000,
});

let closing = false;
async function close(): Promise<void> {
  if (closing) return;
  closing = true;
  try {
    await server.close();
  } finally {
    store.close();
    rmSync(fixtureRoot, {force: true, recursive: true});
  }
}

for (const signal of ["SIGINT", "SIGTERM"] as const) {
  process.once(signal, () => {
    void close().finally(() => process.exit(0));
  });
}

process.once("uncaughtException", (error) => {
  console.error(error);
  void close().finally(() => process.exit(1));
});
process.once("unhandledRejection", (error) => {
  console.error(error);
  void close().finally(() => process.exit(1));
});

try {
  await server.listen({host: "127.0.0.1", port: 8766});
} catch (error: unknown) {
  await close();
  throw error;
}
