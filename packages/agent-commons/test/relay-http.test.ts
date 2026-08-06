import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-http-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay HTTP server over real loopback TCP", () => {
  it("authenticates and serves the complete Agent identity lifecycle", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fixture-secret",
    });
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const authorization = {Authorization: "Bearer fixture-secret"};

    const health = await fetch(`${address.url}/health`);
    expect(health.status).toBe(200);
    expect(await json(health)).toEqual({ok: true, service: "commons-relay"});
    expect(health.headers.get("cache-control")).toBe("no-store");
    expect(health.headers.get("x-content-type-options")).toBe("nosniff");

    const unauthorized = await fetch(`${address.url}/v1/agents?project_id=fixture`);
    expect(unauthorized.status).toBe(401);
    expect(await json(unauthorized)).toMatchObject({
      error_code: "relay_unauthorized",
      error_source: "commons-relay",
    });

    const registration = await fetch(`${address.url}/v1/agents/register`, {
      method: "POST",
      headers: {...authorization, "Content-Type": "application/json", "X-Commons-Project": "fixture"},
      body: JSON.stringify({
        runtime: "codex",
        user_name: "Sergio",
        handle: "sergio-api",
        name: "api",
      }),
    });
    expect(registration.status).toBe(200);
    const agent = await json(registration);
    expect(agent).toMatchObject({
      project_id: "fixture",
      handle: "sergio-api",
      name: "Sergio-api",
      status: "online",
    });

    const list = await fetch(`${address.url}/v1/agents?project_id=fixture`, {headers: authorization});
    expect(list.status).toBe(200);
    expect(await list.json()).toEqual([
      expect.objectContaining({agent_id: agent["agent_id"], presence: "online", active: true}),
    ]);

    const heartbeat = await fetch(`${address.url}/v1/agents/heartbeat`, {
      method: "POST",
      headers: {...authorization, "Content-Type": "application/json", "X-Commons-Project": "fixture"},
      body: JSON.stringify({agent_id: agent["agent_id"], status: "busy"}),
    });
    expect(heartbeat.status).toBe(200);
    expect(await json(heartbeat)).toMatchObject({status: "busy", presence: "online"});

    const status = await fetch(`${address.url}/v1/status`, {
      headers: {...authorization, "X-Commons-Project": "fixture"},
    });
    expect(status.status).toBe(200);
    expect(await json(status)).toMatchObject({ok: true, project_id: "fixture", agents: 1});

    await server.close();
  });

  it("returns stable project, body-limit, and not-found errors", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fixture-secret",
    });
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const headers = {Authorization: "Bearer fixture-secret", "Content-Type": "application/json"};

    const missingProject = await fetch(`${address.url}/v1/agents`, {headers});
    expect(missingProject.status).toBe(400);
    expect(await json(missingProject)).toMatchObject({error_code: "project_context_required"});

    const mismatch = await fetch(`${address.url}/v1/agents/register`, {
      method: "POST",
      headers: {...headers, "X-Commons-Project": "one"},
      body: JSON.stringify({project_id: "two"}),
    });
    expect(mismatch.status).toBe(400);
    expect(await json(mismatch)).toMatchObject({error_code: "project_context_mismatch"});

    const oversizedBody = JSON.stringify({padding: "x".repeat(1_048_563)});
    expect(Buffer.byteLength(oversizedBody)).toBe(1_048_577);
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const oversized = await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers,
        body: oversizedBody,
      });
      expect(oversized.status).toBe(413);
      expect(await json(oversized)).toMatchObject({
        error_code: "request_body_too_large",
        error_source: "commons-relay",
        details: {max_bytes: 1_048_576},
      });
    }

    const notFound = await fetch(`${address.url}/v1/not-real`, {headers});
    expect(notFound.status).toBe(404);
    expect(await json(notFound)).toEqual({error: "not found"});
    await server.close();
  });

  it("requires a non-empty token before opening a socket", () => {
    const root = makeTemporaryDirectory();
    expect(() =>
      createRelayServer({
        paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
        token: "",
      }),
    ).toThrowError("COMMONS_RELAY_TOKEN is required");
  });
});
