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
): RemoteConfigStore {
  const paths = createCommonsPaths({COMMONS_HOME: join(root, "client-home")});
  const config = createRemoteConfigStore({
    paths,
    environment: {COMMONS_RELAY_TOKEN: token},
  });
  config.add({name: "default", url, project: "fixture"});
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
});
