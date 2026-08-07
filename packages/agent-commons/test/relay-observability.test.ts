import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import type {RelayOperationalLogRecord} from "../src/relay/index.js";
import {createRelayServer} from "../src/relay/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-observability-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function json(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

async function waitFor(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("timed out waiting for Relay operational state");
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay operational observability", () => {
  it("separates liveness from readiness and exposes authenticated diagnostics", async () => {
    const root = temporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({paths});
    const server = createRelayServer({paths, token: "fixture-secret", store});
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const authorization = {Authorization: "Bearer fixture-secret"};
    try {
      const health = await fetch(`${address.url}/health`);
      expect(health.status).toBe(200);
      expect(await json(health)).toEqual({ok: true, service: "commons-relay"});
      expect(health.headers.get("x-request-id")).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u,
      );

      const ready = await fetch(`${address.url}/ready`);
      expect(ready.status).toBe(200);
      expect(await json(ready)).toEqual({ok: true, service: "commons-relay", ready: true});

      const unauthorized = await fetch(`${address.url}/v1/operations`);
      expect(unauthorized.status).toBe(401);

      const operations = await fetch(`${address.url}/v1/operations`, {headers: authorization});
      expect(operations.status).toBe(200);
      expect(await json(operations)).toMatchObject({
        ok: true,
        service: "commons-relay",
        ready: true,
        database: {
          journal_mode: "wal",
          foreign_keys: true,
          busy_timeout_ms: 30_000,
        },
        migrations: {
          expected_version: 1,
          current_version: 1,
          expected: 2,
          applied: 2,
          pending: [],
          uncertain_legacy_broadcast_receipts: 0,
        },
        streams: {active: 0},
        requests: {total: expect.any(Number), errors: expect.any(Number)},
      });

      store.close();
      const unavailable = await fetch(`${address.url}/ready`);
      expect(unavailable.status).toBe(503);
      expect(await json(unavailable)).toEqual({
        ok: false,
        service: "commons-relay",
        ready: false,
        reason: "database_unavailable",
      });
    } finally {
      await server.close();
    }
  });

  it("publishes bounded metrics and redacted structured logs", async () => {
    const root = temporaryDirectory();
    const logs: RelayOperationalLogRecord[] = [];
    const token = "fixture-token-must-never-appear";
    const secretBody = "message-body-must-never-appear";
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const server = createRelayServer({
      paths,
      token,
      operationalLog: (record) => logs.push(record),
    });
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const authorization = {Authorization: `Bearer ${token}`};
    const streamAbort = new AbortController();
    try {
      const registration = await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({
          runtime: "codex",
          user_name: "Sergio",
          handle: "sergio-observability",
          workspace: secretBody,
        }),
      });
      expect(registration.status).toBe(200);
      const agent = await json(registration);

      const stream = await fetch(`${address.url}/v1/events?project_id=fixture`, {
        headers: authorization,
        signal: streamAbort.signal,
      });
      expect(stream.status).toBe(200);
      await waitFor(async () => {
        const response = await fetch(`${address.url}/v1/operations`, {headers: authorization});
        return response.ok && ((await json(response))["streams"] as {active?: unknown}).active === 1;
      });

      const message = await fetch(`${address.url}/v1/messages`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({
          sender_agent_id: agent["agent_id"],
          recipient: "broadcast",
          body: secretBody,
        }),
      });
      expect(message.status).toBe(200);

      const metrics = await fetch(`${address.url}/metrics`, {headers: authorization});
      expect(metrics.status).toBe(200);
      expect(metrics.headers.get("content-type")).toContain("text/plain");
      const metricsBody = await metrics.text();
      expect(metricsBody).toContain("commons_relay_ready 1");
      expect(metricsBody).toContain("commons_relay_sse_subscribers 1");
      expect(metricsBody).toContain("commons_relay_migrations_pending 0");
      expect(metricsBody).toMatch(
        /commons_relay_http_requests_total\{method="POST",route="\/v1\/messages",status_class="2xx"\} 1/u,
      );
      expect(metricsBody).toMatch(
        /commons_relay_http_request_duration_seconds_bucket\{method="POST",route="\/v1\/messages",status_class="2xx",le="0\.005"\} [01]/u,
      );
      expect(metricsBody).toMatch(
        /commons_relay_http_request_duration_seconds_bucket\{method="POST",route="\/v1\/messages",status_class="2xx",le="\+Inf"\} 1/u,
      );
      expect(metricsBody).not.toContain(token);
      expect(metricsBody).not.toContain(secretBody);
    } finally {
      streamAbort.abort();
      await server.close();
    }

    expect(logs.some((record) => record.event === "relay.started")).toBe(true);
    expect(logs.some((record) => record.event === "relay.request.completed")).toBe(true);
    expect(logs.some((record) => record.event === "relay.stream.opened")).toBe(true);
    expect(logs.some((record) => record.event === "relay.stream.closed")).toBe(true);
    expect(logs.some((record) => record.event === "relay.stopped")).toBe(true);
    expect(logs.every((record) => typeof record.timestamp === "string")).toBe(true);
    expect(logs.every((record) => record.service === "commons-relay")).toBe(true);
    expect(logs.every((record) => record.process_role === "relay")).toBe(true);
    expect(logs.every((record) => record.protocol_version === 1)).toBe(true);
    const serialized = JSON.stringify(logs);
    expect(serialized).not.toContain(token);
    expect(serialized).not.toContain(secretBody);
    expect(serialized).not.toContain("authorization");
  });
});
