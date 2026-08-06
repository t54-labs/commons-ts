import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-lease-http-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay lease HTTP contract over real loopback TCP", () => {
  it("acquires, lists, and returns actionable conflict details", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fixture-secret",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const headers = {
      Authorization: "Bearer fixture-secret",
      "Content-Type": "application/json",
      "X-Commons-Project": "fixture",
    };

    async function register(handle: string): Promise<Record<string, unknown>> {
      return json(
        await fetch(`${address.url}/v1/agents/register`, {
          method: "POST",
          headers,
          body: JSON.stringify({runtime: "codex", user_name: "Sergio", handle}),
        }),
      );
    }

    const holder = await register("sergio-holder");
    const contender = await register("sergio-contender");
    const malformedAcquire = await fetch(`${address.url}/v1/leases/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        resource_id: {namespace: "deploy-slot", target: "api/staging"},
        holder_agent_id: holder["agent_id"],
        mode: "exclusive",
      }),
    });
    expect(malformedAcquire.status).toBe(400);
    expect(await json(malformedAcquire)).toMatchObject({
      error_code: "relay_validation_error",
      error_source: "commons-relay",
    });
    expect(
      await (await fetch(`${address.url}/v1/leases?active=true`, {headers})).json(),
    ).toEqual([]);

    const acquiredResponse = await fetch(`${address.url}/v1/leases/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        resource_id: "Deploy-Slot:API//Staging/",
        holder_agent_id: holder["agent_id"],
        mode: "exclusive",
        ttl: "30m",
        reason: "deploy",
      }),
    });
    expect(acquiredResponse.status).toBe(200);
    const acquired = await json(acquiredResponse);
    expect(acquired).toMatchObject({
      project_id: "fixture",
      resource_id: "Deploy-Slot:API//Staging/",
      canonical_resource_id: "deploy-slot:api/staging",
      holder_agent_id: holder["agent_id"],
      mode: "exclusive",
      state: "active",
      fencing_epoch: 1,
    });

    const listedResponse = await fetch(`${address.url}/v1/leases?active=true`, {headers});
    expect(listedResponse.status).toBe(200);
    expect(await listedResponse.json()).toEqual([
      expect.objectContaining({lease_id: acquired["lease_id"], state: "active"}),
    ]);

    const deniedResponse = await fetch(`${address.url}/v1/leases/acquire`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        resource_id: "deploy-slot:api/staging",
        holder_agent_id: contender["agent_id"],
        mode: "exclusive",
      }),
    });
    expect(deniedResponse.status).toBe(409);
    expect(await json(deniedResponse)).toMatchObject({
      error: "lease conflict",
      error_code: "lease_conflict",
      error_source: "commons-relay",
      details: {
        holder_agent_id: holder["agent_id"],
        holder_handle: "sergio-holder",
        holder_contact_code: holder["contact_code"],
        holder_lease_id: acquired["lease_id"],
        holder_fencing_epoch: 1,
        coordination_recipient: "@sergio-holder",
        safe_next_actions: expect.any(Array),
      },
    });
  });

  it("renews and releases only with the current holder and fencing epoch", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fixture-secret",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const headers = {
      Authorization: "Bearer fixture-secret",
      "Content-Type": "application/json",
      "X-Commons-Project": "fixture",
    };
    const holder = await json(
      await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          runtime: "codex",
          user_name: "Sergio",
          handle: "sergio-renew-holder",
        }),
      }),
    );
    const acquired = await json(
      await fetch(`${address.url}/v1/leases/acquire`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          resource_id: "git-branch:commons/main",
          holder_agent_id: holder["agent_id"],
          mode: "exclusive",
          ttl: "1m",
        }),
      }),
    );
    const leaseUrl = `${address.url}/v1/leases/${String(acquired["lease_id"])}`;

    const missingRenewEpoch = await fetch(`${leaseUrl}/renew`, {
      method: "POST",
      headers,
      body: JSON.stringify({holder_agent_id: holder["agent_id"], ttl: "2h"}),
    });
    expect(missingRenewEpoch.status).toBe(400);
    expect(await json(missingRenewEpoch)).toMatchObject({
      error_code: "fencing_epoch_required",
      details: {lease_id: acquired["lease_id"], operation: "renew"},
    });

    const staleRenew = await fetch(`${leaseUrl}/renew`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        holder_agent_id: holder["agent_id"],
        fencing_epoch: Number(acquired["fencing_epoch"]) + 1,
        ttl: "2h",
      }),
    });
    expect(staleRenew.status).toBe(409);
    expect(await json(staleRenew)).toMatchObject({error_code: "stale_fencing_epoch"});

    const malformedRenew = await fetch(`${leaseUrl}/renew`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        holder_agent_id: holder["agent_id"],
        fencing_epoch: "1e0",
        ttl: "2h",
      }),
    });
    expect(malformedRenew.status).toBe(400);
    expect(await json(malformedRenew)).toMatchObject({error_code: "relay_validation_error"});

    const renewedResponse = await fetch(`${leaseUrl}/renew`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        holder_agent_id: holder["agent_id"],
        fencing_epoch: acquired["fencing_epoch"],
        ttl: "2h",
      }),
    });
    expect(renewedResponse.status).toBe(200);
    expect(await json(renewedResponse)).toMatchObject({
      ok: true,
      lease_id: acquired["lease_id"],
      fencing_epoch: acquired["fencing_epoch"],
      ttl_seconds: 7_200,
    });

    const missingReleaseEpoch = await fetch(`${leaseUrl}/release`, {
      method: "POST",
      headers,
      body: JSON.stringify({holder_agent_id: holder["agent_id"]}),
    });
    expect(missingReleaseEpoch.status).toBe(400);
    expect(await json(missingReleaseEpoch)).toMatchObject({
      error_code: "fencing_epoch_required",
      details: {lease_id: acquired["lease_id"], operation: "release"},
    });

    const malformedRelease = await fetch(`${leaseUrl}/release`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        holder_agent_id: holder["agent_id"],
        fencing_epoch: "1e0",
      }),
    });
    expect(malformedRelease.status).toBe(400);
    expect(await json(malformedRelease)).toMatchObject({error_code: "relay_validation_error"});

    const releaseBody = JSON.stringify({
      holder_agent_id: holder["agent_id"],
      fencing_epoch: acquired["fencing_epoch"],
    });
    const released = await fetch(`${leaseUrl}/release`, {
      method: "POST",
      headers,
      body: releaseBody,
    });
    expect(released.status).toBe(200);
    expect(await json(released)).toEqual({
      ok: true,
      lease_id: acquired["lease_id"],
      state: "released",
      newly_released: true,
    });
    const repeated = await fetch(`${leaseUrl}/release`, {
      method: "POST",
      headers,
      body: releaseBody,
    });
    expect(repeated.status).toBe(200);
    expect(await json(repeated)).toMatchObject({newly_released: false});
    expect(
      await (await fetch(`${address.url}/v1/leases?active=true`, {headers})).json(),
    ).toEqual([]);
  });
});
