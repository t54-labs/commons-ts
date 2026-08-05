import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-message-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote message CLI over real Relay HTTP", () => {
  it("sends, collects, reads, and acknowledges broadcast and direct messages", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "client-home");
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const environment = {COMMONS_HOME: home, COMMONS_RELAY_TOKEN: "fixture-secret"};

    async function invoke(...argv: string[]): Promise<Record<string, unknown> | unknown[]> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli([...argv, "--json"], {environment, cwd: root, io});
      if (exitCode !== 0) throw new Error(`${stdout.join("")}\n${stderr.join("")}`);
      expect(stderr).toEqual([]);
      return JSON.parse(stdout.join("")) as Record<string, unknown> | unknown[];
    }

    await invoke("user", "set", "--name", "Sergio");
    await invoke(
      "remote",
      "add",
      "default",
      "--url",
      address.url,
      "--project",
      "fixture",
    );
    const sender = (await invoke(
      "remote",
      "agent",
      "register",
      "--runtime",
      "codex",
      "--handle",
      "sender",
    )) as Record<string, unknown>;
    const reader = (await invoke(
      "remote",
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--handle",
      "reader",
    )) as Record<string, unknown>;

    const broadcast = (await invoke(
      "remote",
      "msg",
      "broadcast",
      "PLAN: coordinate staging",
      "--sender",
      String(sender["agent_id"]),
      "--type",
      "plan",
    )) as Record<string, unknown>;
    expect(broadcast).toMatchObject({
      sender_agent_id: sender["agent_id"],
      recipient_agent_id: null,
      message_type: "plan",
    });
    const inbox = (await invoke(
      "remote",
      "inbox",
      "--agent",
      String(reader["agent_id"]),
      "--limit",
      "500",
    )) as Record<string, unknown>;
    expect(inbox).toMatchObject({
      messages: [expect.objectContaining({message_id: broadcast["message_id"]})],
      page: {returned_count: 1, window_complete: true, legacy_response: false},
    });
    expect(
      await invoke(
        "remote",
        "msg",
        "ack",
        String(broadcast["message_id"]),
        "--agent",
        String(reader["agent_id"]),
      ),
    ).toMatchObject({newly_acked: true});
    expect(
      await invoke(
        "remote",
        "msg",
        "read",
        String(broadcast["message_id"]),
        "--agent",
        String(reader["agent_id"]),
      ),
    ).toMatchObject({receipt_summary: {acked_count: 1, all_acked: true}});

    const messageFile = join(root, "handoff.txt");
    writeFileSync(messageFile, "private context packet", "utf8");
    const direct = await invoke(
      "remote",
      "msg",
      "send",
      String(reader["contact_code"]),
      "--file",
      messageFile,
      "--sender",
      String(sender["agent_id"]),
      "--type",
      "context",
    );
    expect(direct).toMatchObject({
      recipient_agent_id: reader["agent_id"],
      body: "private context packet",
      message_type: "context",
    });
    const items = await invoke(
      "remote",
      "msg",
      "inbox",
      "--agent",
      String(reader["agent_id"]),
      "--items-only",
    );
    expect(items).toEqual(
      expect.arrayContaining([expect.objectContaining({message_id: (direct as Record<string, unknown>)["message_id"]})]),
    );
  });
});
