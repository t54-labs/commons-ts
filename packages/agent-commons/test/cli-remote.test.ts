import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {mkdir} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const relayServers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-remote-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(relayServers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote Agent CLI over real Relay HTTP", () => {
  it("persists a private remote and runs the attributed Agent lifecycle", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "client-home");
    const workspace = join(root, "private", "platform-api");
    await mkdir(workspace, {recursive: true});
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const environment = {
      COMMONS_HOME: home,
      COMMONS_AGENT_RUNTIME: "cline",
      TEAM_RELAY_TOKEN: "fixture-secret",
      TEAM_CONSOLE_TOKEN: "console-fixture-secret",
      HTTP_PROXY: "not-a-url",
      NO_PROXY: "",
    };

    async function invoke(...argv: string[]): Promise<{
      exitCode: number;
      stdout: string;
      stderr: string;
    }> {
      const stdout: string[] = [];
      const stderr: string[] = [];
      const io: CliIo = {
        stdout: (value) => stdout.push(value),
        stderr: (value) => stderr.push(value),
      };
      const exitCode = await runCli(argv, {environment, cwd: workspace, io});
      return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
    }

    expect((await invoke("user", "set", "--name", "Sergio", "--json")).exitCode).toBe(0);
    const added = await invoke(
      "remote",
      "add",
      "default",
      "--url",
      `${address.url}/`,
      "--token-env",
      "TEAM_RELAY_TOKEN",
      "--console-token-env",
      "TEAM_CONSOLE_TOKEN",
      "--project",
      "fixture",
      "--json",
    );
    expect(added.exitCode).toBe(0);
    expect(JSON.parse(added.stdout)).toMatchObject({
      ok: true,
      name: "default",
      url: address.url,
      token_env: "TEAM_RELAY_TOKEN",
      console_token_env: "TEAM_CONSOLE_TOKEN",
      project: "fixture",
    });
    expect(readFileSync(join(home, "remotes.json"), "utf8")).not.toContain("fixture-secret");

    const status = await invoke("remote", "status", "--json");
    expect(status.exitCode).toBe(0);
    expect(JSON.parse(status.stdout)).toMatchObject({
      ok: true,
      remote: "default",
      project: "fixture",
      legacy_protocol: false,
    });

    const registration = await invoke(
      "remote",
      "agent",
      "register",
      "--runtime",
      "codex",
      "--workspace",
      workspace,
      "--device-name",
      "Sergio Mac",
      "--handle",
      "api",
      "--name",
      "API worker",
      "--json",
    );
    expect(registration.exitCode).toBe(0);
    expect(registration.stderr).toBe("");
    const agent = JSON.parse(registration.stdout) as Record<string, unknown>;
    expect(agent).toMatchObject({
      project_id: "fixture",
      handle: "sergio-api",
      name: "Sergio-API worker",
      user_name: "Sergio",
      host: "Sergio Mac",
      workspace: "platform-api",
      workspace_path_redacted: true,
    });
    const automaticRegistration = await invoke(
      "remote",
      "agent",
      "register",
      "--runtime",
      "auto",
      "--handle",
      "automatic",
      "--name",
      "Automatic worker",
      "--json",
    );
    expect(automaticRegistration.exitCode).toBe(0);
    expect(JSON.parse(automaticRegistration.stdout)).toMatchObject({
      runtime: "cline",
      handle: "sergio-automatic",
    });

    const listed = await invoke("remote", "agent", "list", "--json");
    expect(listed.exitCode).toBe(0);
    expect(JSON.parse(listed.stdout)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: agent["agent_id"], handle: "sergio-api"}),
        expect.objectContaining({handle: "sergio-automatic", runtime: "cline"}),
      ]),
    );
    const heartbeat = await invoke(
      "remote",
      "agent",
      "heartbeat",
      "--agent",
      String(agent["agent_id"]),
      "--status",
      "busy",
      "--json",
    );
    expect(heartbeat.exitCode).toBe(0);
    expect(JSON.parse(heartbeat.stdout)).toMatchObject({
      agent_id: agent["agent_id"],
      status: "busy",
      active: true,
    });
  });
});
