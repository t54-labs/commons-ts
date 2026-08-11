import Database from "better-sqlite3";
import {createServer, type Server} from "node:http";
import {mkdtempSync, rmSync} from "node:fs";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createRelayClient, type RelayClient} from "../src/client/index.js";
import {
  createCommonsPaths,
  createRemoteConfigStore,
  type RemoteConfigStore,
} from "../src/config/index.js";
import {RemoteClientError, RemotePolicyDenied} from "../src/contracts/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const clients: RelayClient[] = [];
const relayServers: RelayServer[] = [];
const rawServers: Server[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-client-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function addRemote(
  root: string,
  url: string,
  token = "fixture-secret",
  consoleToken?: string,
  project = "fixture",
): RemoteConfigStore {
  const paths = createCommonsPaths({COMMONS_HOME: join(root, "client-home")});
  const config = createRemoteConfigStore({
    paths,
    environment: {
      COMMONS_RELAY_TOKEN: token,
      ...(consoleToken === undefined ? {} : {COMMONS_CONSOLE_TOKEN: consoleToken}),
    },
  });
  config.add({
    name: "default",
    url,
    project,
    ...(consoleToken === undefined ? {} : {consoleTokenEnv: "COMMONS_CONSOLE_TOKEN"}),
  });
  return config;
}

async function listenRaw(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.close()));
  await Promise.all(relayServers.splice(0).map(async (server) => server.close()));
  await Promise.all(
    rawServers.splice(0).map(
      async (server) =>
        new Promise<void>((resolve, reject) =>
          server.close((error) => (error ? reject(error) : resolve())),
        ),
    ),
  );
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay HTTP client", () => {
  it("binds task and lease responses to a canonical Project when requested through an alias", async () => {
    const root = makeTemporaryDirectory();
    const relayPaths = createCommonsPaths({COMMONS_HOME: join(root, "relay-home")});
    const server = createRelayServer({
      paths: relayPaths,
      token: "fixture-secret",
    });
    relayServers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const canonicalClient = createRelayClient({
      config: addRemote(join(root, "canonical"), address.url, "fixture-secret", undefined, "core"),
    });
    const aliasClient = createRelayClient({
      config: addRemote(
        join(root, "alias"),
        address.url,
        "fixture-secret",
        undefined,
        "Engineering Team",
      ),
    });
    clients.push(canonicalClient, aliasClient);

    await expect(aliasClient.listTasks()).resolves.toEqual([]);

    const holder = await canonicalClient.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-alias-holder",
    });
    const database = new Database(relayPaths.relayDatabase);
    database
      .prepare("UPDATE projects SET display_name = ? WHERE project_id = ?")
      .run("Engineering Team", "core");
    database.close();
    const contender = await aliasClient.registerAgent({
      runtime: "claude-code",
      user_name: "Sergio",
      handle: "sergio-alias-contender",
    });

    await expect(
      aliasClient.createTask({project_id: "another-project", title: "Wrong Project"}),
    ).rejects.toMatchObject({code: "project_context_mismatch", source: "commons-client"});

    const created = await aliasClient.createTask({
      project_id: "Engineering Team",
      title: "Canonical response binding",
    });
    expect(created.project_id).toBe("core");
    const updated = await aliasClient.updateTask(created.task_id, {
      project_id: "Engineering Team",
      summary: "Updated through an alias",
      expected_version: created.version,
    });
    expect(updated).toMatchObject({project_id: "core", version: 2});
    await expect(aliasClient.listTasks()).resolves.toEqual([
      expect.objectContaining({task_id: created.task_id, project_id: "core"}),
    ]);
    await expect(aliasClient.getTask(created.task_id)).resolves.toMatchObject({
      project_id: "core",
      task_id: created.task_id,
    });

    const acquired = await aliasClient.acquireLease({
      project_id: "Engineering Team",
      resource_id: "deploy-slot:alias/staging",
      holder_agent_id: holder["agent_id"],
      mode: "exclusive",
      ttl: "1m",
    });
    expect(acquired).toMatchObject({
      project_id: "core",
      lease_id: expect.stringMatching(/^lease_/u),
    });
    await expect(aliasClient.listLeases(true)).resolves.toEqual([
      expect.objectContaining({lease_id: acquired.lease_id, project_id: "core"}),
    ]);
    await expect(
      aliasClient.renewLease(
        acquired.lease_id,
        String(holder["agent_id"]),
        acquired.fencing_epoch,
        "2m",
      ),
    ).resolves.toMatchObject({project_id: "core", lease_id: acquired.lease_id});
    await expect(
      aliasClient.acquireLease({
        resource_id: "deploy-slot:alias/staging",
        holder_agent_id: contender["agent_id"],
        mode: "exclusive",
      }),
    ).rejects.toMatchObject({
      code: "lease_conflict",
      details: {
        project_id: "core",
        safe_next_actions: expect.arrayContaining([
          expect.stringMatching(/--project core/u),
        ]),
      },
    });
    await expect(
      aliasClient.releaseLease(
        acquired.lease_id,
        String(holder["agent_id"]),
        acquired.fencing_epoch,
      ),
    ).resolves.toMatchObject({ok: true, lease_id: acquired.lease_id});
  });

  it("rejects a task response bound to a different Project", async () => {
    const task = {
      task_id: "task_fixture",
      project_id: "another-project",
      title: "Wrong Project",
      summary: null,
      owner_agent_id: null,
      status: "created",
      current_step: null,
      next_step: null,
      blocked_reason: null,
      progress_percent: null,
      version: 1,
      created_at: "2026-08-10T12:00:00Z",
      updated_at: "2026-08-10T12:00:00Z",
      completed_at: null,
      owner: null,
      blocked_by: [],
    };
    const server = createServer((request, response) => {
      request.resume();
      if (request.method === "GET" && request.url?.startsWith("/v1/status")) {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({ok: true, project_id: "fixture"}));
        return;
      }
      response.writeHead(201, {"Content-Type": "application/json"});
      response.end(JSON.stringify(task));
    });
    rawServers.push(server);
    const client = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), await listenRaw(server)),
    });
    clients.push(client);

    await expect(client.createTask({title: "Must stay in fixture"})).rejects.toMatchObject({
      code: "relay_invalid_response",
      source: "commons-client",
    });
  });

  it("refreshes a canonical binding when Project creation races a task mutation", async () => {
    let statusRequests = 0;
    let taskRequests = 0;
    const server = createServer((request, response) => {
      request.resume();
      if (request.method === "GET" && request.url?.startsWith("/v1/status")) {
        statusRequests += 1;
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          ok: true,
          project_id: statusRequests === 1 ? "Engineering Team" : "core",
        }));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/tasks") {
        taskRequests += 1;
        response.writeHead(201, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          task_id: "task_race",
          project_id: "core",
          title: "Race-safe task",
          summary: null,
          owner_agent_id: null,
          status: "created",
          current_step: null,
          next_step: null,
          blocked_reason: null,
          progress_percent: null,
          version: 1,
          created_at: "2026-08-10T12:00:00Z",
          updated_at: "2026-08-10T12:00:00Z",
          completed_at: null,
          owner: null,
          blocked_by: [],
        }));
        return;
      }
      response.writeHead(404).end();
    });
    rawServers.push(server);
    const client = createRelayClient({
      config: addRemote(
        makeTemporaryDirectory(),
        await listenRaw(server),
        "fixture-secret",
        undefined,
        "Engineering Team",
      ),
    });
    clients.push(client);

    await expect(client.createTask({title: "Race-safe task"})).resolves.toMatchObject({
      task_id: "task_race",
      project_id: "core",
    });
    expect(statusRequests).toBe(2);
    expect(taskRequests).toBe(1);
  });

  it("falls back to raw exact binding when a legacy Relay has no status route", async () => {
    let taskRequests = 0;
    let leaseRequests = 0;
    const server = createServer((request, response) => {
      request.resume();
      if (request.method === "GET" && request.url?.startsWith("/v1/status")) {
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "not found"}));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/tasks") {
        taskRequests += 1;
        response.writeHead(201, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          task_id: "task_legacy",
          project_id: taskRequests === 1 ? "fixture" : "another-project",
          title: "Legacy task",
          summary: null,
          owner_agent_id: null,
          status: "created",
          current_step: null,
          next_step: null,
          blocked_reason: null,
          progress_percent: null,
          version: 1,
          created_at: "2026-08-10T12:00:00Z",
          updated_at: "2026-08-10T12:00:00Z",
          completed_at: null,
          owner: null,
          blocked_by: [],
        }));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/leases/acquire") {
        leaseRequests += 1;
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          lease_id: "lease_legacy",
          project_id: "fixture",
          resource_id: "path:legacy",
          canonical_resource_id: "path:legacy",
          mode: "write",
          holder_agent_id: "agent_legacy",
          reason: null,
          state: "active",
          fencing_epoch: 1,
          acquired_at: "2026-08-10T12:00:00Z",
          expires_at: 1_786_000_000,
          released_at: null,
        }));
        return;
      }
      response.writeHead(404).end();
    });
    rawServers.push(server);
    const client = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), await listenRaw(server)),
    });
    clients.push(client);

    await expect(client.createTask({title: "Legacy task"})).resolves.toMatchObject({
      task_id: "task_legacy",
      project_id: "fixture",
    });
    await expect(client.createTask({title: "Legacy task"})).rejects.toMatchObject({
      code: "relay_invalid_response",
      source: "commons-client",
    });
    await expect(
      client.acquireLease({resource_id: "path:legacy", holder_agent_id: "agent_legacy"}),
    ).resolves.toMatchObject({lease_id: "lease_legacy", project_id: "fixture"});
    expect(taskRequests).toBe(2);
    expect(leaseRequests).toBe(1);
  });

  it("isolates in-flight canonical bindings across dynamic remote configuration", async () => {
    function projectServer(projectId: string): Server {
      return createServer((request, response) => {
        request.resume();
        if (request.method === "GET" && request.url?.startsWith("/v1/status")) {
          response.writeHead(200, {"Content-Type": "application/json"});
          response.end(JSON.stringify({ok: true, project_id: projectId}));
          return;
        }
        if (request.method === "GET" && request.url?.startsWith("/v1/tasks")) {
          response.writeHead(200, {"Content-Type": "application/json"});
          response.end("[]");
          return;
        }
        if (request.method === "POST" && request.url === "/v1/tasks") {
          response.writeHead(201, {"Content-Type": "application/json"});
          response.end(JSON.stringify({
            task_id: `task_${projectId}`,
            project_id: projectId,
            title: "Dynamic remote task",
            summary: null,
            owner_agent_id: null,
            status: "created",
            current_step: null,
            next_step: null,
            blocked_reason: null,
            progress_percent: null,
            version: 1,
            created_at: "2026-08-10T12:00:00Z",
            updated_at: "2026-08-10T12:00:00Z",
            completed_at: null,
            owner: null,
            blocked_by: [],
          }));
          return;
        }
        response.writeHead(404).end();
      });
    }

    const firstServer = projectServer("first-project");
    const secondServer = projectServer("second-project");
    rawServers.push(firstServer, secondServer);
    const firstUrl = await listenRaw(firstServer);
    const secondUrl = await listenRaw(secondServer);
    const root = makeTemporaryDirectory();
    const config = addRemote(root, firstUrl, "fixture-secret", undefined, "Team Display");
    const client = createRelayClient({config});
    clients.push(client);

    await expect(client.listTasks()).resolves.toEqual([]);
    config.add({name: "default", url: secondUrl, project: "Team Display"});
    await expect(client.createTask({title: "Dynamic remote task"})).resolves.toMatchObject({
      task_id: "task_second-project",
      project_id: "second-project",
    });
  });

  it("runs the Agent identity lifecycle over real loopback TCP", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const client = createRelayClient({config: addRemote(root, address.url)});
    clients.push(client);

    await expect(client.status()).resolves.toMatchObject({
      ok: true,
      remote: "default",
      url: address.url,
      project: "fixture",
      auth_ready: true,
      legacy_protocol: false,
    });
    const agent = await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-client",
      name: "client",
    });
    expect(agent).toMatchObject({
      project_id: "fixture",
      handle: "sergio-client",
      name: "Sergio-client",
    });
    await expect(client.listAgents()).resolves.toEqual([
      expect.objectContaining({agent_id: agent["agent_id"], active: true}),
    ]);
    await expect(
      client.heartbeatAgent(String(agent["agent_id"]), "busy"),
    ).resolves.toMatchObject({status: "busy", presence: "online"});
  });

  it("normalizes runtime identity at the public raw registration boundary", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const client = createRelayClient({config: addRemote(root, address.url)});
    clients.push(client);

    await expect(
      client.request({
        method: "POST",
        path: "/v1/agents/register",
        project: "fixture",
        payload: {
          runtime: "auto",
          user_name: "Sergio",
          handle: "sergio-raw-client",
        },
      }),
    ).resolves.toMatchObject({runtime: "custom"});
  });

  it("rejects project mismatches locally and preserves Relay policy errors", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const client = createRelayClient({config: addRemote(root, address.url)});
    clients.push(client);

    await expect(
      client.request({
        method: "POST",
        path: "/v1/agents/register",
        project: "fixture",
        payload: {project_id: "another"},
      }),
    ).rejects.toMatchObject({
      code: "project_context_mismatch",
      source: "commons-client",
    });
    await expect(
      client.request({
        method: "POST",
        path: "/v1/agents/register",
        project: "fixture",
        payload: {invalid: undefined},
      }),
    ).rejects.toMatchObject({code: "relay_payload_invalid", source: "commons-client"});
    await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-conflict",
    });
    await expect(
      client.registerAgent({
        runtime: "claude-code",
        user_name: "Sergio",
        handle: "sergio-conflict",
      }),
    ).rejects.toBeInstanceOf(RemotePolicyDenied);

    const unauthorized = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), address.url, "wrong-secret"),
    });
    clients.push(unauthorized);
    await expect(unauthorized.listAgents()).rejects.toMatchObject({
      code: "relay_unauthorized",
      source: "commons-relay",
    });
  });

  it("bypasses a poisoned proxy for loopback without reverse DNS", async () => {
    const server = createServer((request, response) => {
      if (request.url === "/health") {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({ok: true, service: "commons-relay"}));
        return;
      }
      response.writeHead(404, {"Content-Type": "application/json"});
      response.end(JSON.stringify({error: "not found"}));
    });
    rawServers.push(server);
    const url = await listenRaw(server);
    const root = makeTemporaryDirectory();
    const client = createRelayClient({
      config: addRemote(root, url),
      environment: {
        HTTP_PROXY: "not-a-url",
        HTTPS_PROXY: "not-a-url",
        NO_PROXY: "",
      },
    });
    clients.push(client);

    await expect(client.health()).resolves.toEqual({ok: true, service: "commons-relay"});
  });

  it("bounds retries, response size, and request duration", async () => {
    let requests = 0;
    const server = createServer((request, response) => {
      requests += 1;
      if (request.url === "/flaky" && requests < 3) {
        response.writeHead(503, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "temporarily unavailable"}));
        return;
      }
      if (request.url === "/large") {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({payload: "x".repeat(256)}));
        return;
      }
      if (request.url === "/slow") {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.write('{"ok":');
        return;
      }
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify({ok: true}));
    });
    rawServers.push(server);
    const url = await listenRaw(server);
    const root = makeTemporaryDirectory();
    const client = createRelayClient({
      config: addRemote(root, url),
      timeoutMs: 50,
      maxResponseBytes: 128,
      retryDelaysMs: [1, 1],
    });
    clients.push(client);

    await expect(
      client.request({method: "GET", path: "/flaky", requireAuth: false}),
    ).resolves.toEqual({ok: true});
    expect(requests).toBe(3);
    await expect(
      client.request({method: "GET", path: "/large", requireAuth: false}),
    ).rejects.toMatchObject({code: "relay_response_too_large"});
    await expect(
      client.request({method: "GET", path: "/slow", requireAuth: false, retry: false}),
    ).rejects.toEqual(
      expect.objectContaining<Partial<RemoteClientError>>({code: "relay_timeout"}),
    );
  });

  it("cancels in-flight reconciliation requests when its supervising worker stops", async () => {
    const server = createServer((_request, _response) => {
      // Keep the request open until the client-side supervisor aborts it.
    });
    rawServers.push(server);
    const url = await listenRaw(server);
    const controller = new AbortController();
    const client = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), url),
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    clients.push(client);

    const startedAt = Date.now();
    const request = client.request({
      method: "GET",
      path: "/blocked-reconciliation",
      requireAuth: false,
      retry: false,
    });
    setTimeout(() => controller.abort(), 25);
    await expect(request).rejects.toMatchObject({code: "relay_request_cancelled"});
    expect(Date.now() - startedAt).toBeLessThan(1_000);
  });

  it("cancels retry backoff and event streams through the client lifecycle signal", async () => {
    const server = createServer((request, response) => {
      if (request.url?.startsWith("/v1/events")) {
        response.writeHead(200, {"Content-Type": "text/event-stream"});
        response.write(": keep-alive\n\n");
        return;
      }
      response.writeHead(503, {"Content-Type": "application/json"});
      response.end(JSON.stringify({error: "retry later"}));
    });
    rawServers.push(server);
    const url = await listenRaw(server);

    const retryController = new AbortController();
    const retryClient = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), url),
      retryDelaysMs: [5_000],
      signal: retryController.signal,
    });
    clients.push(retryClient);
    const retryStartedAt = Date.now();
    const retryRequest = retryClient.request({
      method: "GET",
      path: "/retry",
      requireAuth: false,
    });
    setTimeout(() => retryController.abort(), 25);
    await expect(retryRequest).rejects.toMatchObject({code: "relay_request_cancelled"});
    expect(Date.now() - retryStartedAt).toBeLessThan(1_000);

    const streamController = new AbortController();
    const streamClient = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), url),
      eventStreamTimeoutMs: 5_000,
      signal: streamController.signal,
    });
    clients.push(streamClient);
    const stream = streamClient.streamEvents();
    const next = stream.next();
    setTimeout(() => streamController.abort(), 25);
    await expect(next).resolves.toEqual({done: true, value: undefined});
  });

  it("preserves retryable status when an event proxy returns HTML", async () => {
    const server = createServer((_request, response) => {
      response.writeHead(503, {"Content-Type": "text/html"});
      response.end("<h1>temporarily unavailable</h1>");
    });
    rawServers.push(server);
    const url = await listenRaw(server);
    const client = createRelayClient({
      config: addRemote(makeTemporaryDirectory(), url),
      eventStreamTimeoutMs: 500,
    });
    clients.push(client);

    await expect(client.streamEvents().next()).rejects.toMatchObject({
      code: "relay_http_503",
      details: {http_status: 503},
    });
  });

  it("negotiates the frozen Python console event stream when v1 events is absent", async () => {
    const requests: string[] = [];
    let suppliedConsoleToken = "";
    const event = {
      event_id: 1,
      project_id: "fixture",
      event_type: "agent.registered",
      actor_agent_id: "agent_legacy",
      resource_id: null,
      payload: {runtime: "codex"},
      created_at: "2026-08-05T23:30:00Z",
    };
    const server = createServer((request, response) => {
      requests.push(`${request.method ?? ""} ${request.url ?? ""}`);
      if (request.url?.startsWith("/v1/events")) {
        response.writeHead(404, {"Content-Type": "application/json"});
        response.end(JSON.stringify({error: "not found", error_code: "not_found"}));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/console/session") {
        const chunks: Buffer[] = [];
        request.on("data", (chunk: Buffer) => chunks.push(chunk));
        request.on("end", () => {
          suppliedConsoleToken = String(
            (JSON.parse(Buffer.concat(chunks).toString("utf8")) as {token?: unknown}).token ?? "",
          );
          response.writeHead(200, {
            "Content-Type": "application/json",
            "Set-Cookie": "commons_console_session=legacy-session; Path=/; HttpOnly; SameSite=Strict",
          });
          response.end(JSON.stringify({ok: true, role: "operator"}));
        });
        return;
      }
      if (request.url?.startsWith("/v1/console/events")) {
        expect(request.headers.cookie).toBe("commons_console_session=legacy-session");
        response.writeHead(200, {"Content-Type": "text/event-stream"});
        response.end(`id: 1\nevent: activity\ndata: ${JSON.stringify(event)}\n\n`);
        return;
      }
      response.writeHead(404).end();
    });
    rawServers.push(server);
    const url = await listenRaw(server);
    const client = createRelayClient({
      config: addRemote(
        makeTemporaryDirectory(),
        url,
        "relay-fixture-secret",
        "console-fixture-secret",
      ),
      eventStreamTimeoutMs: 500,
    });
    clients.push(client);

    await expect(client.validateEventCursor()).resolves.toBeNull();
    await expect(client.streamEvents().next()).resolves.toEqual({done: false, value: event});
    expect(requests).toEqual([
      "GET /v1/events/checkpoint?after=0&binding=v1&project_id=fixture",
      "GET /v1/events?project_id=fixture&after=0",
      "POST /v1/console/session",
      "GET /v1/console/events?project_id=fixture&after=0",
    ]);
    expect(suppliedConsoleToken).toBe("console-fixture-secret");
  });
});
