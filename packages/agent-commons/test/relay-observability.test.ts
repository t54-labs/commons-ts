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
        activity: {
          database_transactions: {total: 0, denied: 0, errors: 0},
          agent_heartbeats: {total: 0},
          lease_conflicts: {total: 0},
        },
        backup: {
          state: "missing",
          last_success_at: null,
          age_seconds: null,
          max_age_seconds: 86_400,
        },
      });

      await store.backup(join(root, "backups", "relay.db"));
      const backedUp = await fetch(`${address.url}/v1/operations`, {headers: authorization});
      expect(backedUp.status).toBe(200);
      expect(await json(backedUp)).toMatchObject({
        backup: {
          state: "current",
          last_success_at: expect.any(String),
          age_seconds: expect.any(Number),
          max_age_seconds: 86_400,
        },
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

      const contenderRegistration = await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({
          runtime: "claude-code",
          user_name: "Sergio",
          handle: "sergio-observability-contender",
        }),
      });
      expect(contenderRegistration.status).toBe(200);
      const contender = await json(contenderRegistration);

      const heartbeat = await fetch(`${address.url}/v1/agents/heartbeat`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({agent_id: agent["agent_id"], status: "busy"}),
      });
      expect(heartbeat.status).toBe(200);

      const acquired = await fetch(`${address.url}/v1/leases/acquire`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({
          resource_id: "deploy-slot:fixture/staging",
          holder_agent_id: agent["agent_id"],
          mode: "exclusive",
          ttl: "30m",
        }),
      });
      expect(acquired.status).toBe(200);
      const denied = await fetch(`${address.url}/v1/leases/acquire`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({
          resource_id: "deploy-slot:fixture/staging",
          holder_agent_id: contender["agent_id"],
          mode: "exclusive",
          ttl: "30m",
        }),
      });
      expect(denied.status).toBe(409);
      const sameHolderDenied = await fetch(`${address.url}/v1/leases/acquire`, {
        method: "POST",
        headers: {
          ...authorization,
          "Content-Type": "application/json",
          "X-Commons-Project": "fixture",
        },
        body: JSON.stringify({
          resource_id: "deploy-slot:fixture/staging",
          holder_agent_id: agent["agent_id"],
          mode: "exclusive",
          ttl: "30m",
        }),
      });
      expect(sameHolderDenied.status).toBe(409);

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
      expect(metricsBody).toContain(
        'commons_relay_agent_heartbeats_total{status="busy"} 1',
      );
      expect(metricsBody).toContain(
        'commons_relay_lease_conflicts_total{kind="other_holder"} 1',
      );
      expect(metricsBody).toContain(
        'commons_relay_lease_conflicts_total{kind="same_holder"} 1',
      );
      expect(metricsBody).toContain(
        'commons_relay_database_transactions_total{operation="agent_heartbeat",outcome="success"} 1',
      );
      expect(metricsBody).toContain(
        'commons_relay_database_transactions_total{operation="lease_acquire",outcome="denied"} 2',
      );
      expect(metricsBody).toMatch(
        /commons_relay_database_transaction_duration_seconds_bucket\{operation="lease_acquire",outcome="denied",le="\+Inf"\} 2/u,
      );
      expect(metricsBody).not.toContain(token);
      expect(metricsBody).not.toContain(secretBody);
      expect(metricsBody).not.toContain(String(agent["agent_id"]));
      expect(metricsBody).not.toContain("deploy-slot:fixture/staging");

      const operations = await fetch(`${address.url}/v1/operations`, {headers: authorization});
      expect(await json(operations)).toMatchObject({
        activity: {
          database_transactions: {total: 7, denied: 2, errors: 0},
          agent_heartbeats: {total: 1},
          lease_conflicts: {total: 2},
        },
      });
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
