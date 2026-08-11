import {Response, type fetch as undiciFetch} from "undici";
import {describe, expect, it, vi} from "vitest";
import {createRelayClient} from "../src/client/index.js";
import type {RemoteConfigStore, RemoteDefinition} from "../src/config/index.js";

function remoteConfig(current: () => RemoteDefinition): RemoteConfigStore {
  return {
    load: () => ({remotes: {default: current()}}),
    add: () => {
      throw new Error("not used by this test");
    },
    get: () => current(),
    tokenFor: () => "relay-secret",
    tokenForConsole: () => "console-secret",
  };
}

function mockFetch(
  implementation: (url: URL, init: Record<string, unknown>) => Promise<Response>,
): typeof undiciFetch {
  return vi.fn(async (input: unknown, init: unknown) =>
    implementation(
      input instanceof URL ? input : new URL(String(input)),
      (init ?? {}) as Record<string, unknown>,
    )) as unknown as typeof undiciFetch;
}

describe("Relay client composition", () => {
  it("keeps dynamic remote selection and bounded retries in the transport", async () => {
    let remote: RemoteDefinition = {url: "http://127.0.0.1:41001", project: "fixture"};
    const attempts = new Map<string, number>();
    const sleeps: number[] = [];
    const fetch = mockFetch(async (url) => {
      const count = (attempts.get(url.host) ?? 0) + 1;
      attempts.set(url.host, count);
      if (count === 1) {
        return new Response(JSON.stringify({error: "retry"}), {
          status: 503,
          headers: {"content-type": "application/json"},
        });
      }
      return new Response(JSON.stringify({ok: true, host: url.host}), {
        headers: {"content-type": "application/json"},
      });
    });
    const client = createRelayClient({
      config: remoteConfig(() => remote),
      fetch,
      retryDelaysMs: [7],
      sleep: async (milliseconds) => {
        sleeps.push(milliseconds);
      },
    });

    await expect(client.health()).resolves.toEqual({ok: true, host: "127.0.0.1:41001"});
    remote = {url: "http://127.0.0.1:41002", project: "fixture"};
    await expect(client.health()).resolves.toEqual({ok: true, host: "127.0.0.1:41002"});
    expect(sleeps).toEqual([7, 7]);
    await client.close();
    await expect(client.health()).rejects.toMatchObject({code: "relay_client_closed"});
  });

  it("refreshes the canonical Project binding after a mutation race", async () => {
    let statusRequests = 0;
    const fetch = mockFetch(async (url, init) => {
      if (url.pathname === "/v1/status") {
        statusRequests += 1;
        return new Response(
          JSON.stringify({
            ok: true,
            project_id: statusRequests === 1 ? "Engineering Team" : "core",
          }),
          {headers: {"content-type": "application/json"}},
        );
      }
      expect(JSON.parse(String(init["body"]))).toMatchObject({
        project_id: "Engineering Team",
      });
      return new Response(
        JSON.stringify({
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
        }),
        {status: 201, headers: {"content-type": "application/json"}},
      );
    });
    const client = createRelayClient({
      config: remoteConfig(() => ({
        url: "http://127.0.0.1:41003",
        project: "Engineering Team",
      })),
      fetch,
    });

    await expect(client.createTask({title: "Race-safe task"})).resolves.toMatchObject({
      task_id: "task_race",
      project_id: "core",
    });
    expect(statusRequests).toBe(2);
    await client.close();
  });

  it("preserves the legacy Console-session event fallback", async () => {
    const requests: string[] = [];
    const event = {
      event_id: 1,
      project_id: "fixture",
      event_type: "agent.registered",
      actor_agent_id: "agent_legacy",
      resource_id: null,
      payload: {runtime: "codex"},
      created_at: "2026-08-05T23:30:00Z",
    };
    const fetch = mockFetch(async (url, init) => {
      requests.push(`${String(init["method"])} ${url.pathname}`);
      if (url.pathname === "/v1/events") {
        return new Response(JSON.stringify({error: "not found"}), {
          status: 404,
          headers: {"content-type": "application/json"},
        });
      }
      if (url.pathname === "/v1/console/session") {
        expect(JSON.parse(String(init["body"]))).toEqual({token: "console-secret"});
        return new Response(JSON.stringify({ok: true}), {
          headers: {
            "content-type": "application/json",
            "set-cookie": "commons_console_session=legacy-session; Path=/; HttpOnly",
          },
        });
      }
      return new Response(`id: 1\ndata: ${JSON.stringify(event)}\n\n`, {
        headers: {"content-type": "text/event-stream"},
      });
    });
    const client = createRelayClient({
      config: remoteConfig(() => ({url: "http://127.0.0.1:41004", project: "fixture"})),
      fetch,
      eventStreamTimeoutMs: 500,
    });

    const stream = client.streamEvents();
    await expect(stream.next()).resolves.toEqual({done: false, value: event});
    expect(requests).toEqual([
      "GET /v1/events",
      "POST /v1/console/session",
      "GET /v1/console/events",
    ]);
    await stream.return(undefined);
    await client.close();
  });
});
