import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {
  ConsoleAgentDetailValidator,
  ConsoleAgentsPageValidator,
  ConsoleDayActivityValidator,
  ConsoleDirectorySnapshotValidator,
  ConsoleLeasesPageValidator,
  ConsoleLoginResultValidator,
  ConsoleMessagesPageValidator,
  ConsoleOverviewValidator,
  ConsoleProjectDetailValidator,
  ConsoleProjectOverviewDetailValidator,
  ConsoleSessionValidator,
  ConsoleTasksPageValidator,
  ConsoleVillageSnapshotValidator,
} from "../src/contracts/index.js";
import {CONSOLE_COOKIE_NAME, createRelayServer, type RelayServer} from "../src/relay/index.js";
import {openRelayStore, type RelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];
const stores: RelayStore[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-console-http-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function sessionCookie(response: Response): string {
  const value = response.headers.get("set-cookie");
  expect(value).toContain(`${CONSOLE_COOKIE_NAME}=`);
  return value!.split(";", 1)[0]!;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const store of stores.splice(0)) store.close();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay Console HTTP and SSE", () => {
  it("exchanges the team token for a strict cookie and serves every read-only Console route", async () => {
    const root = makeTemporaryDirectory();
    let sequence = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-08T12:00:00Z"),
      nowSeconds: () => new Date("2026-08-08T12:00:00Z").getTime() / 1_000,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      randomIndex: () => 0,
    });
    stores.push(store);
    const sender = store.registerAgent({
      project_id: "fixture-console",
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-console-sender",
      contact_code: "SEND01",
      host: "Fixture Mac",
    });
    const reader = store.registerAgent({
      project_id: "fixture-console",
      runtime: "claude-code",
      user_name: "Sergio",
      handle: "sergio-console-reader",
      contact_code: "READ01",
      host: "Fixture Linux",
    });
    store.createTask({
      project_id: "fixture-console",
      title: "Exercise Console HTTP",
      owner_agent_id: sender.agent_id,
      status: "in_progress",
    });
    store.sendMessage({
      project_id: "fixture-console",
      sender_agent_id: sender.agent_id,
      recipient: "broadcast",
      message_type: "plan",
      body: "PLAN: exercise every Console route",
    });
    store.sendMessage({
      project_id: "fixture-console",
      sender_agent_id: sender.agent_id,
      recipient: reader.agent_id,
      message_type: "context",
      body: "Inspect the Console response",
    });
    store.acquireLease({
      project_id: "fixture-console",
      resource_id: "path:fixture/console",
      holder_agent_id: sender.agent_id,
      mode: "exclusive",
      ttl: "30m",
    });

    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "server-home")}),
      token: "team-token",
      store,
      workspaceId: "fixture-workspace",
      workspaceName: "Fixture Team",
      eventPollIntervalMs: 10,
      eventStreamLifetimeMs: 60,
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});

    const unauthorized = await fetch(`${address.url}/v1/console/overview`, {
      headers: {Authorization: "Bearer team-token"},
    });
    expect(unauthorized.status).toBe(401);
    expect(await unauthorized.json()).toMatchObject({error_code: "console_unauthorized"});

    const invalidLogin = await fetch(`${address.url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: "wrong"}),
    });
    expect(invalidLogin.status).toBe(401);
    expect(await invalidLogin.json()).toMatchObject({error_code: "console_invalid_token"});

    const login = await fetch(`${address.url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: "team-token"}),
    });
    expect(login.status).toBe(200);
    expect(ConsoleLoginResultValidator.Check(await login.clone().json())).toBe(true);
    expect(login.headers.get("set-cookie")).toContain("HttpOnly; SameSite=Strict");
    expect(login.headers.get("set-cookie")).not.toContain("Secure");
    const cookie = sessionCookie(login);
    const headers = {Cookie: cookie};

    const session = await fetch(`${address.url}/v1/console/session`, {headers});
    expect(ConsoleSessionValidator.Check(await session.json())).toBe(true);

    const overview = await fetch(`${address.url}/v1/console/overview`, {headers});
    const overviewPayload = await overview.json();
    expect(ConsoleOverviewValidator.Check(overviewPayload)).toBe(true);
    expect(overviewPayload).toMatchObject({workspace: {id: "fixture-workspace", name: "Fixture Team"}});

    const projects = await fetch(`${address.url}/v1/console/projects`, {headers});
    expect(await projects.json()).toMatchObject({projects: [expect.objectContaining({project_id: "fixture-console"})]});

    const village = await fetch(`${address.url}/v1/console/village`, {headers});
    expect(ConsoleVillageSnapshotValidator.Check(await village.json())).toBe(true);

    const directory = await fetch(`${address.url}/v1/console/directory`, {headers});
    expect(ConsoleDirectorySnapshotValidator.Check(await directory.json())).toBe(true);

    const day = await fetch(`${address.url}/v1/console/day?date=2026-08-08`, {headers});
    expect(ConsoleDayActivityValidator.Check(await day.json())).toBe(true);

    const project = await fetch(`${address.url}/v1/console/projects/fixture-console`, {headers});
    expect(ConsoleProjectDetailValidator.Check(await project.json())).toBe(true);

    const summary = await fetch(`${address.url}/v1/console/projects/fixture-console/summary`, {headers});
    expect(ConsoleProjectOverviewDetailValidator.Check(await summary.json())).toBe(true);

    const agents = await fetch(
      `${address.url}/v1/console/projects/fixture-console/agents?limit=1&filter=all`,
      {headers},
    );
    expect(ConsoleAgentsPageValidator.Check(await agents.json())).toBe(true);

    const tasks = await fetch(`${address.url}/v1/console/projects/fixture-console/tasks?limit=10`, {headers});
    expect(ConsoleTasksPageValidator.Check(await tasks.json())).toBe(true);

    const broadcasts = await fetch(
      `${address.url}/v1/console/projects/fixture-console/broadcasts?limit=10`,
      {headers},
    );
    expect(ConsoleMessagesPageValidator.Check(await broadcasts.json())).toBe(true);

    const leases = await fetch(
      `${address.url}/v1/console/projects/fixture-console/leases?limit=10&filter=active`,
      {headers},
    );
    expect(ConsoleLeasesPageValidator.Check(await leases.json())).toBe(true);

    const detail = await fetch(
      `${address.url}/v1/console/projects/fixture-console/agents/${reader.agent_id}?limit=10`,
      {headers},
    );
    expect(ConsoleAgentDetailValidator.Check(await detail.json())).toBe(true);

    const unknownConsoleRoute = await fetch(`${address.url}/v1/console/not-real`, {headers});
    expect(unknownConsoleRoute.status).toBe(404);
    expect(await unknownConsoleRoute.json()).toEqual({
      error: "not found",
      error_code: "not_found",
      error_source: "commons-relay",
    });

    const consoleEvents = await fetch(`${address.url}/v1/console/events?after=0`, {headers});
    expect(consoleEvents.status).toBe(200);
    const eventBody = await consoleEvents.text();
    expect(eventBody).toContain("event: activity\n");
    expect(eventBody).toContain('"project_id":"fixture-console"');
    expect(eventBody).toContain(": keep-alive\n\n");

    const audit = await fetch(`${address.url}/v1/audit?project_id=fixture-console&limit=10`, {
      headers: {Authorization: "Bearer team-token"},
    });
    expect(audit.status).toBe(200);
    expect(await audit.json()).toEqual(expect.arrayContaining([expect.objectContaining({event_type: "task.created"})]));

    const proxiedLogin = await fetch(`${address.url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json", "X-Forwarded-Proto": "https"},
      body: JSON.stringify({token: "team-token"}),
    });
    expect(proxiedLogin.headers.get("set-cookie")).toContain("Secure");

    const logout = await fetch(`${address.url}/v1/console/session`, {method: "DELETE", headers});
    expect(await logout.json()).toEqual({ok: true});
    expect(logout.headers.get("set-cookie")).toContain("Max-Age=0");
  });

  it("allows a deployment to separate the Console token from the Agent Relay token", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "relay-token",
      consoleToken: "console-token",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});

    const relayTokenLogin = await fetch(`${address.url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: "relay-token"}),
    });
    expect(relayTokenLogin.status).toBe(401);
    const consoleTokenLogin = await fetch(`${address.url}/v1/console/session`, {
      method: "POST",
      headers: {"Content-Type": "application/json"},
      body: JSON.stringify({token: "console-token"}),
    });
    expect(consoleTokenLogin.status).toBe(200);
  });
});
