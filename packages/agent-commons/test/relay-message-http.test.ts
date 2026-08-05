import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-message-http-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

async function payload(response: Response): Promise<Record<string, unknown>> {
  return (await response.json()) as Record<string, unknown>;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay message HTTP contract over real loopback TCP", () => {
  it("serves send, legacy and envelope inbox, archive, and per-Agent ACK", async () => {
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
      return payload(
        await fetch(`${address.url}/v1/agents/register`, {
          method: "POST",
          headers,
          body: JSON.stringify({runtime: "codex", user_name: "Sergio", handle}),
        }),
      );
    }

    const sender = await register("sergio-sender");
    const reader = await register("sergio-reader");
    const outsider = await register("sergio-outsider");
    const sentResponse = await fetch(`${address.url}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sender_agent_id: sender["agent_id"],
        recipient: "broadcast",
        message_type: "plan",
        body: "PLAN: coordinate staging",
      }),
    });
    expect(sentResponse.status).toBe(200);
    const sent = await payload(sentResponse);
    expect(sent).toMatchObject({
      sender_agent_id: sender["agent_id"],
      recipient_agent_id: null,
      audience_policy: "active_agents_at_send",
    });

    const legacyInbox = await fetch(
      `${address.url}/v1/inbox?project_id=fixture&agent_id=${String(reader["agent_id"])}`,
      {headers},
    );
    expect(legacyInbox.status).toBe(200);
    expect(await legacyInbox.json()).toEqual([
      expect.objectContaining({message_id: sent["message_id"], acknowledged_by_agent: false}),
    ]);
    const envelope = await fetch(
      `${address.url}/v1/inbox?project_id=fixture&agent_id=${String(reader["agent_id"])}&limit=500&envelope=true`,
      {headers},
    );
    expect(envelope.status).toBe(200);
    expect(await payload(envelope)).toMatchObject({
      messages: [expect.objectContaining({message_id: sent["message_id"]})],
      page: {
        requested_limit: 500,
        effective_limit: 200,
        server_limit: 200,
        returned_count: 1,
        has_more: false,
        window_complete: true,
        truncated: false,
        next_cursor: null,
      },
    });

    const ack = await fetch(`${address.url}/v1/messages/${String(sent["message_id"])}/ack`, {
      method: "POST",
      headers,
      body: JSON.stringify({agent_id: reader["agent_id"]}),
    });
    expect(ack.status).toBe(200);
    expect(await payload(ack)).toMatchObject({
      ok: true,
      message_id: sent["message_id"],
      agent_id: reader["agent_id"],
      newly_acked: true,
    });
    const archive = await fetch(
      `${address.url}/v1/messages/${String(sent["message_id"])}?project_id=fixture&agent_id=${String(reader["agent_id"])}`,
      {headers},
    );
    expect(archive.status).toBe(200);
    expect(await payload(archive)).toMatchObject({
      message_id: sent["message_id"],
      receipt_summary: {acked_count: 1, eligible_agent_count: 2, all_acked: false},
    });

    const direct = await fetch(`${address.url}/v1/messages`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        sender_agent_id: sender["agent_id"],
        recipient: `@${String(reader["handle"])}`,
        body: "private handoff",
      }),
    });
    const directMessage = await payload(direct);
    const denied = await fetch(
      `${address.url}/v1/messages/${String(directMessage["message_id"])}?project_id=fixture&agent_id=${String(outsider["agent_id"])}`,
      {headers},
    );
    expect(denied.status).toBe(409);
    expect(await payload(denied)).toMatchObject({
      error_code: "message_access_denied",
      error_source: "commons-relay",
    });

    const invalidLimit = await fetch(
      `${address.url}/v1/inbox?project_id=fixture&agent_id=${String(reader["agent_id"])}&limit=not-a-number&envelope=true`,
      {headers},
    );
    expect(invalidLimit.status).toBe(400);
    expect(await payload(invalidLimit)).toMatchObject({
      error_code: "invalid_query_parameter",
      details: {parameter: "limit", value: "not-a-number"},
    });
  });
});
