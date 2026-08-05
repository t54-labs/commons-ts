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
const relayServers: RelayServer[] = [];
const rawServers: Server[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-message-client-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function clientFor(root: string, url: string): RelayClient {
  const paths = createCommonsPaths({COMMONS_HOME: join(root, "client-home")});
  const config = createRemoteConfigStore({
    paths,
    environment: {COMMONS_RELAY_TOKEN: "fixture-secret"},
  });
  config.add({name: "default", url, project: "fixture"});
  const client = createRelayClient({config, environment: {}});
  clients.push(client);
  return client;
}

async function listenRaw(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

afterEach(async () => {
  await Promise.all(clients.splice(0).map(async (client) => client.close()));
  await Promise.all(relayServers.splice(0).map(async (server) => server.close()));
  for (const server of rawServers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  }
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay durable message client", () => {
  it("collects multiple pages without losing receipts or archive access", async () => {
    const root = makeTemporaryDirectory();
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const client = clientFor(root, address.url);
    const sender = await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-sender",
    });
    const readerA = await client.registerAgent({
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-reader-a",
    });
    const readerB = await client.registerAgent({
      runtime: "claude-code",
      user_name: "Sergio",
      handle: "sergio-reader-b",
    });
    const sent = [];
    for (let index = 0; index < 205; index += 1) {
      sent.push(
        await client.sendMessage({
          sender_agent_id: sender["agent_id"],
          recipient: "broadcast",
          body: `message ${String(index).padStart(3, "0")}`,
        }),
      );
    }

    const inbox = await client.inbox(String(readerA["agent_id"]), {limit: 500});
    expect(inbox.messages).toHaveLength(205);
    expect(inbox.page).toMatchObject({
      requested_limit: 500,
      returned_count: 205,
      server_limit: 200,
      pages_fetched: 2,
      has_more: false,
      window_complete: true,
      truncated: false,
      next_cursor: null,
      completeness: "complete",
      legacy_response: false,
    });

    const target = sent.at(-1)!;
    expect(await client.ackMessage(target.message_id, String(readerA["agent_id"]))).toMatchObject({
      newly_acked: true,
    });
    expect(await client.getMessage(target.message_id, String(readerA["agent_id"]))).toMatchObject({
      receipt_summary: {acked_count: 1, eligible_agent_count: 2, all_acked: false},
    });
    expect(
      (await client.inbox(String(readerA["agent_id"]), {unreadOnly: true, limit: 500})).messages,
    ).not.toEqual(expect.arrayContaining([expect.objectContaining({message_id: target.message_id})]));
    expect(
      (await client.inbox(String(readerB["agent_id"]), {unreadOnly: true, limit: 500})).messages,
    ).toEqual(expect.arrayContaining([expect.objectContaining({message_id: target.message_id})]));
    expect(
      await client.sendMessage({
        sender_agent_id: sender["agent_id"],
        recipient: readerB["contact_code"],
        body: "private handoff",
      }),
    ).toMatchObject({recipient_agent_id: readerB["agent_id"], audience_policy: "direct_recipient"});
  });

  it("marks a capped legacy list response as incomplete instead of silently truncating", async () => {
    let requests = 0;
    const legacyMessages = Array.from({length: 200}, (_, index) => ({
      message_id: `msg_${index}`,
      body: "legacy",
    }));
    const server = createServer((_request, response) => {
      requests += 1;
      response.writeHead(200, {"Content-Type": "application/json"});
      response.end(JSON.stringify(legacyMessages));
    });
    rawServers.push(server);
    const client = clientFor(makeTemporaryDirectory(), await listenRaw(server));

    const result = await client.inbox("reader", {limit: 500});
    expect(result.messages).toHaveLength(200);
    expect(result.page).toMatchObject({
      returned_count: 200,
      window_complete: false,
      truncated: true,
      completeness: "unknown_legacy",
      legacy_response: true,
      next_cursor: null,
    });
    expect(requests).toBe(1);
  });
});
