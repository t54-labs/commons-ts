import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";

const temporaryDirectories: string[] = [];
const servers: RelayServer[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-remote-lease-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  await Promise.all(servers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote lease CLI over real Relay HTTP", () => {
  it("acquires, explains conflicts, renews, lists, and releases with fencing", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "client-home");
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    servers.push(server);
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const environment = {COMMONS_HOME: home, COMMONS_RELAY_TOKEN: "fixture-secret"};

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
      const exitCode = await runCli(argv, {environment, cwd: root, io});
      return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
    }

    async function invokeJson<T = Record<string, unknown>>(...argv: string[]): Promise<T> {
      const result = await invoke(...argv, "--json");
      expect(result.exitCode, result.stderr || result.stdout).toBe(0);
      expect(result.stderr).toBe("");
      return JSON.parse(result.stdout) as T;
    }

    await invokeJson("user", "set", "--name", "Sergio");
    await invokeJson(
      "remote",
      "add",
      "team",
      "--url",
      address.url,
      "--project",
      "fixture",
    );
    const holder = await invokeJson(
      "remote",
      "agent",
      "register",
      "--remote",
      "team",
      "--runtime",
      "codex",
      "--handle",
      "holder",
    );
    const contender = await invokeJson(
      "remote",
      "agent",
      "register",
      "--remote",
      "team",
      "--runtime",
      "claude-code",
      "--handle",
      "contender",
    );
    const holderId = String(holder["agent_id"]);
    const missingAgent = await invoke(
      "remote",
      "lease",
      "acquire",
      "deploy-slot:api/staging",
      "--remote",
      "team",
      "--json",
    );
    expect(missingAgent.exitCode).toBe(2);
    expect(missingAgent.stdout).toBe("");
    expect(missingAgent.stderr).toContain("the following arguments are required: --agent");

    const acquired = await invokeJson(
      "remote",
      "lease",
      "acquire",
      "deploy-slot:api/staging",
      "--remote",
      "team",
      "--mode",
      "exclusive",
      "--ttl",
      "1m",
      "--reason",
      "staging deploy",
      "--agent",
      holderId,
    );
    expect(acquired).toMatchObject({
      project_id: "fixture",
      canonical_resource_id: "deploy-slot:api/staging",
      holder_agent_id: holderId,
      fencing_epoch: 1,
    });

    const sameHolder = await invoke(
      "remote",
      "lease",
      "acquire",
      "deploy-slot:api/staging",
      "--remote",
      "team",
      "--mode",
      "exclusive",
      "--ttl",
      "2h",
      "--agent",
      holderId,
      "--json",
    );
    expect(sameHolder.exitCode).toBe(1);
    expect(sameHolder.stderr).toBe("");
    expect(JSON.parse(sameHolder.stdout)).toMatchObject({
      error_code: "lease_already_held",
      details: {
        same_holder: true,
        safe_next_actions: expect.arrayContaining([
          expect.stringMatching(/remote lease renew .*--remote team.*--project fixture.*--ttl 2h/),
        ]),
      },
    });

    const conflict = await invoke(
      "remote",
      "lease",
      "acquire",
      "DEPLOY-SLOT:api//staging/",
      "--remote",
      "team",
      "--mode",
      "exclusive",
      "--agent",
      String(contender["agent_id"]),
      "--json",
    );
    expect(conflict.exitCode).toBe(1);
    expect(conflict.stderr).toBe("");
    expect(JSON.parse(conflict.stdout)).toMatchObject({
      error_code: "lease_conflict",
      details: {
        coordination_recipient: "@sergio-holder",
        safe_next_actions: expect.arrayContaining([
          expect.stringMatching(/remote msg send @sergio-holder .*--remote team/),
        ]),
      },
    });

    expect(
      await invokeJson<unknown[]>("remote", "lease", "list", "--remote", "team", "--active"),
    ).toEqual([expect.objectContaining({lease_id: acquired["lease_id"]})]);

    const missingEpoch = await invoke(
      "remote",
      "lease",
      "renew",
      String(acquired["lease_id"]),
      "--remote",
      "team",
      "--agent",
      holderId,
      "--json",
    );
    expect(missingEpoch.exitCode).toBe(1);
    expect(missingEpoch.stderr).toBe("");
    expect(JSON.parse(missingEpoch.stdout)).toMatchObject({
      error_code: "fencing_epoch_required",
      error_source: "commons-client",
      details: {
        lease_id: acquired["lease_id"],
        operation: "renew",
        safe_next_actions: [
          expect.stringMatching(/remote lease list --remote team --project fixture --active --json/),
        ],
      },
    });

    const malformedEpoch = await invoke(
      "remote",
      "lease",
      "renew",
      String(acquired["lease_id"]),
      "--remote",
      "team",
      "--agent",
      holderId,
      "--fencing-epoch",
      "1e0",
      "--json",
    );
    expect(malformedEpoch.exitCode).toBe(2);
    expect(malformedEpoch.stdout).toBe("");
    expect(malformedEpoch.stderr).toContain("argument --fencing-epoch: invalid int value: '1e0'");

    expect(
      await invokeJson(
        "remote",
        "lease",
        "renew",
        String(acquired["lease_id"]),
        "--remote",
        "team",
        "--agent",
        holderId,
        "--fencing-epoch",
        String(acquired["fencing_epoch"]),
        "--ttl",
        "2h",
      ),
    ).toMatchObject({ok: true, ttl_seconds: 7_200});

    const missingReleaseEpoch = await invoke(
      "remote",
      "lease",
      "release",
      String(acquired["lease_id"]),
      "--remote",
      "team",
      "--agent",
      holderId,
      "--json",
    );
    expect(missingReleaseEpoch.exitCode).toBe(1);
    expect(missingReleaseEpoch.stderr).toBe("");
    expect(JSON.parse(missingReleaseEpoch.stdout)).toMatchObject({
      error_code: "fencing_epoch_required",
      details: {operation: "release"},
    });

    expect(
      await invokeJson(
        "remote",
        "lease",
        "release",
        String(acquired["lease_id"]),
        "--remote",
        "team",
        "--agent",
        holderId,
        "--fencing-epoch",
        String(acquired["fencing_epoch"]),
      ),
    ).toMatchObject({ok: true, newly_released: true});
    expect(
      await invokeJson(
        "remote",
        "lease",
        "release",
        String(acquired["lease_id"]),
        "--remote",
        "team",
        "--agent",
        holderId,
        "--fencing-epoch",
        String(acquired["fencing_epoch"]),
      ),
    ).toMatchObject({ok: true, newly_released: false});
    expect(
      await invokeJson<unknown[]>("remote", "lease", "list", "--remote", "team", "--active"),
    ).toEqual([]);
  });
});
