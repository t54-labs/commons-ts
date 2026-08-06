import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-cli-local-lease-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local resource and lease CLI", () => {
  it("coordinates aliases, conflicts, fencing, Board snapshots, and force release", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const environment = {COMMONS_HOME: home};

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
    const holder = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "holder",
    );
    const contender = await invokeJson(
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "contender",
    );
    const alias = await invokeJson(
      "resource",
      "alias",
      "add",
      "staging",
      "env:fixture/staging",
    );
    expect(alias).toEqual({alias: "staging", canonical_id: "env:fixture/staging"});
    expect(await invokeJson<unknown[]>("resource", "list")).toEqual([
      expect.objectContaining({canonical_id: "env:fixture/staging"}),
    ]);

    const acquired = await invokeJson(
      "lease",
      "acquire",
      "env:fixture/staging",
      "--mode",
      "exclusive",
      "--ttl",
      "30m",
      "--reason",
      "deploy",
      "--agent",
      String(holder["agent_id"]),
    );
    expect(acquired).toEqual({
      lease_id: expect.stringMatching(/^lease_/),
      resource_id: "env:fixture/staging",
      mode: "exclusive",
      holder_agent_id: holder["agent_id"],
      fencing_epoch: 1,
      expires_at: expect.any(Number),
    });

    const denied = await invoke(
      "lease",
      "acquire",
      "STAGING",
      "--mode",
      "exclusive",
      "--agent",
      String(contender["agent_id"]),
      "--json",
    );
    expect(denied.exitCode).toBe(2);
    expect(denied.stderr).toBe("");
    expect(JSON.parse(denied.stdout)).toMatchObject({
      error_code: "policy_denied",
      error_source: "commons-policy",
      details: {
        holder_agent_id: holder["agent_id"],
        holder_lease_id: acquired["lease_id"],
      },
    });
    expect(await invokeJson("lease", "conflicts", "staging", "--mode", "exclusive")).toEqual({
      resource_id: "staging",
      mode: "exclusive",
      conflicts: [expect.objectContaining({lease_id: acquired["lease_id"]})],
    });
    expect(await invokeJson<unknown[]>("lease", "active")).toEqual([
      expect.objectContaining({lease_id: acquired["lease_id"]}),
    ]);
    expect(await invokeJson("resource", "show", "staging")).toMatchObject({
      canonical_id: "env:fixture/staging",
      aliases: [{alias: "staging", canonical_id: "env:fixture/staging"}],
      leases: [expect.objectContaining({lease_id: acquired["lease_id"]})],
    });

    const staleRenew = await invoke(
      "lease",
      "renew",
      String(acquired["lease_id"]),
      "--ttl",
      "2h",
      "--agent",
      String(holder["agent_id"]),
      "--fencing-epoch",
      "2",
      "--json",
    );
    expect(staleRenew.exitCode).toBe(2);
    expect(JSON.parse(staleRenew.stdout)).toMatchObject({error_code: "stale_fencing_epoch"});
    expect(
      await invokeJson(
        "lease",
        "renew",
        String(acquired["lease_id"]),
        "--ttl",
        "2h",
        "--agent",
        String(holder["agent_id"]),
        "--fencing-epoch",
        "1",
      ),
    ).toMatchObject({ok: true, lease_id: acquired["lease_id"], expires_at: expect.any(Number)});
    expect(
      await invokeJson(
        "lease",
        "release",
        String(acquired["lease_id"]),
        "--agent",
        String(holder["agent_id"]),
        "--fencing-epoch",
        "1",
      ),
    ).toEqual({ok: true, lease_id: acquired["lease_id"]});

    const successor = await invokeJson(
      "lease",
      "acquire",
      "staging",
      "--mode",
      "exclusive",
      "--agent",
      String(contender["agent_id"]),
    );
    expect(successor).toMatchObject({fencing_epoch: 2, holder_agent_id: contender["agent_id"]});
    const missingReason = await invoke(
      "lease",
      "force-release",
      String(successor["lease_id"]),
      "--agent",
      String(holder["agent_id"]),
      "--json",
    );
    expect(missingReason.exitCode).toBe(2);
    expect(missingReason.stderr).toContain("the following arguments are required: --reason");
    expect(
      await invokeJson(
        "lease",
        "force-release",
        String(successor["lease_id"]),
        "--reason",
        "holder process crashed",
        "--agent",
        String(holder["agent_id"]),
      ),
    ).toEqual({
      ok: true,
      lease_id: successor["lease_id"],
      reason: "holder process crashed",
    });
    expect(await invokeJson<unknown[]>("lease", "list", "--active")).toEqual([]);

    expect(
      JSON.parse(readFileSync(join(home, "board", "leases", `${String(successor["lease_id"])}.json`), "utf8")),
    ).toMatchObject({state: "force_released", fencing_epoch: 2});
    expect(JSON.parse(readFileSync(join(home, "board", "status.json"), "utf8"))).toMatchObject({
      active_leases: [],
    });
    const auditTypes = readFileSync(join(home, "board", "audit", "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as {event_type: string}).event_type);
    expect(auditTypes).toEqual(
      expect.arrayContaining([
        "resource.alias_added",
        "lease.granted",
        "lease.denied",
        "lease.renewed",
        "lease.released",
        "lease.force_released",
      ]),
    );
  });
});
