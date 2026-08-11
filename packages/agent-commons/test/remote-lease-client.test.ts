import {createServer, type Server} from "node:http";
import {mkdtempSync, rmSync} from "node:fs";
import type {AddressInfo} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createRelayClient, type RelayClient} from "../src/client/index.js";
import {createCommonsPaths, createRemoteConfigStore} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const clients: RelayClient[] = [];
const servers: RelayServer[] = [];
const rawServers: Server[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-lease-client-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function clientFor(root: string, url: string, project = "fixture"): RelayClient {
  const config = createRemoteConfigStore({
    paths: createCommonsPaths({COMMONS_HOME: join(root, "client-home")}),
    environment: {COMMONS_RELAY_TOKEN: "fixture-secret"},
  });
  config.add({name: "team", url, project});
  const client = createRelayClient({config, remote: "team", environment: {}});
  clients.push(client);
  return client;
}

async function listenRaw(server: Server): Promise<string> {
  await new Promise<void>((resolvePromise, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolvePromise();
    });
  });
  const address = server.address() as AddressInfo;
  return `http://127.0.0.1:${address.port}`;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.close()));
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  await Promise.all(
    rawServers.splice(0).map(
      async (server) =>
        new Promise<void>((resolvePromise, reject) =>
          server.close((error) => (error ? reject(error) : resolvePromise())),
        ),
    ),
  );
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay lease client", () => {
  it("refreshes a canonical binding when Project creation races a lease denial", async () => {
    let statusRequests = 0;
    let acquireRequests = 0;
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
      if (request.method === "POST" && request.url === "/v1/leases/acquire") {
        acquireRequests += 1;
        response.writeHead(409, {"Content-Type": "application/json"});
        response.end(JSON.stringify({
          error: "lease conflict",
          error_code: "lease_conflict",
          error_source: "commons-relay",
          details: {
            project_id: "core",
            resource_id: "path:race",
            holder_agent_id: "agent_holder",
          },
        }));
        return;
      }
      response.writeHead(404).end();
    });
    rawServers.push(server);
    const client = clientFor(
      makeTemporaryDirectory(),
      await listenRaw(server),
      "Engineering Team",
    );

    await expect(
      client.acquireLease({resource_id: "path:race", holder_agent_id: "agent_requester"}),
    ).rejects.toMatchObject({
      code: "lease_conflict",
      details: expect.objectContaining({project_id: "core"}),
    });
    expect(statusRequests).toBe(2);
    expect(acquireRequests).toBe(1);
  });

  it("coordinates acquire, conflict guidance, renewal, listing, and release", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const client = clientFor(root, address.url);
    const holder = await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-client-holder",
    });
    const contender = await client.registerAgent({
      runtime: "claude-code",
      user_name: "Sergio",
      handle: "sergio-client-contender",
    });

    const acquired = await client.acquireLease({
      resource_id: "deploy-slot:api/staging",
      holder_agent_id: holder["agent_id"],
      mode: "exclusive",
      ttl: "1m",
    });
    expect(acquired).toMatchObject({holder_agent_id: holder["agent_id"], fencing_epoch: 1});
    expect(await client.listLeases(true)).toEqual([
      expect.objectContaining({lease_id: acquired.lease_id}),
    ]);

    await expect(
      client.acquireLease({
        resource_id: "DEPLOY-SLOT:api//staging/",
        holder_agent_id: contender["agent_id"],
        mode: "exclusive",
      }),
    ).rejects.toMatchObject({
      code: "lease_conflict",
      details: expect.objectContaining({
        coordination_recipient: "@sergio-client-holder",
        safe_next_actions: expect.arrayContaining([
          expect.stringMatching(/--remote team.*--project fixture.*--sender agent_/),
        ]),
      }),
    });

    await expect(
      client.acquireLease({
        resource_id: "deploy-slot:api/staging",
        holder_agent_id: holder["agent_id"],
        mode: "exclusive",
        ttl: "2h",
      }),
    ).rejects.toMatchObject({
      code: "lease_already_held",
      details: expect.objectContaining({
        same_holder: true,
        safe_next_actions: expect.arrayContaining([
          expect.stringMatching(
            new RegExp(`remote lease renew ${acquired.lease_id}.*--remote team.*--ttl 2h`),
          ),
        ]),
      }),
    });

    const renewed = await client.renewLease(
      acquired.lease_id,
      String(holder["agent_id"]),
      acquired.fencing_epoch,
      "2h",
    );
    expect(renewed).toMatchObject({
      ok: true,
      lease_id: acquired.lease_id,
      fencing_epoch: acquired.fencing_epoch,
      ttl_seconds: 7_200,
    });
    expect(
      await client.releaseLease(
        acquired.lease_id,
        String(holder["agent_id"]),
        acquired.fencing_epoch,
      ),
    ).toMatchObject({ok: true, newly_released: true});
    expect(await client.listLeases(true)).toEqual([]);
  });

  it("rejects lease responses that are malformed or cross request context", async () => {
    const record = {
      lease_id: "lease_fixture",
      project_id: "fixture",
      resource_id: "deploy-slot:api/staging",
      canonical_resource_id: "deploy-slot:api/staging",
      mode: "exclusive",
      holder_agent_id: "agent_holder",
      reason: null,
      state: "active",
      fencing_epoch: 1,
      acquired_at: "2026-08-06T03:00:00Z",
      expires_at: 1_786_000_000,
      released_at: null,
    };
    const server = createServer((request, response) => {
      request.resume();
      if (request.method === "GET" && request.url?.startsWith("/v1/status")) {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({ok: true, project_id: "fixture"}));
        return;
      }
      response.writeHead(200, {"Content-Type": "application/json"});
      if (request.method === "GET") {
        response.end(JSON.stringify([{...record, project_id: "another-project"}]));
      } else if (request.url === "/v1/leases/acquire") {
        response.end(JSON.stringify({...record, holder_agent_id: "agent_other"}));
      } else if (request.url?.endsWith("/renew")) {
        response.end(
          JSON.stringify({
            ...record,
            ok: true,
            lease_id: "lease_other",
            previous_expires_at: 1_785_999_000,
            ttl_seconds: 1_800,
          }),
        );
      } else {
        response.end(
          JSON.stringify({
            ok: true,
            lease_id: "lease_other",
            state: "released",
            newly_released: true,
          }),
        );
      }
    });
    rawServers.push(server);
    const client = clientFor(makeTemporaryDirectory(), await listenRaw(server));

    await expect(client.listLeases()).rejects.toMatchObject({code: "relay_invalid_response"});
    await expect(
      client.acquireLease({resource_id: "deploy-slot:api/staging", holder_agent_id: "agent"}),
    ).rejects.toMatchObject({code: "relay_invalid_response"});
    await expect(
      client.renewLease("lease_fixture", "agent_holder", 1, "30m"),
    ).rejects.toMatchObject({code: "relay_invalid_response"});
    await expect(
      client.releaseLease("lease_fixture", "agent_holder", 1),
    ).rejects.toMatchObject({code: "relay_invalid_response"});
  });

  it("rejects policy details that point at another Project", async () => {
    const server = createServer((request, response) => {
      request.resume();
      if (request.method === "GET" && request.url?.startsWith("/v1/status")) {
        response.writeHead(200, {"Content-Type": "application/json"});
        response.end(JSON.stringify({ok: true, project_id: "fixture"}));
        return;
      }
      response.writeHead(409, {"Content-Type": "application/json"});
      response.end(
        JSON.stringify({
          error: "lease conflict",
          error_code: "lease_conflict",
          error_source: "commons-relay",
          details: {
            project_id: "another-project",
            resource_id: "deploy-slot:api/staging",
            holder_agent_id: "agent_other",
          },
        }),
      );
    });
    rawServers.push(server);
    const client = clientFor(makeTemporaryDirectory(), await listenRaw(server));

    await expect(
      client.acquireLease({
        resource_id: "deploy-slot:api/staging",
        holder_agent_id: "agent_requester",
      }),
    ).rejects.toMatchObject({code: "relay_invalid_response", source: "commons-client"});
  });
});
