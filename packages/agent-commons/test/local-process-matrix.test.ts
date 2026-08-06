import Database from "better-sqlite3";
import {spawnSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";

interface Runtime {
  label: "python" | "typescript";
  command: string;
  prefix: string[];
}

interface Invocation {
  exitCode: number | null;
  stderr: string;
  stdout: string;
}

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptCli = join(packageRoot, "dist", "cli", "commons.js");
const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-process-matrix-"));
  temporaryDirectories.push(directory);
  return directory;
}

function runtime(label: Runtime["label"]): Runtime {
  if (label === "python") {
    if (!pythonCli) throw new Error("COMMONS_PYTHON_CLI is required for the compatibility matrix");
    return {label, command: pythonCli, prefix: []};
  }
  return {label, command: process.execPath, prefix: [typescriptCli]};
}

function invoke(runtimeValue: Runtime, home: string, ...argv: string[]): Invocation {
  const result = spawnSync(
    runtimeValue.command,
    [...runtimeValue.prefix, ...argv, "--json"],
    {
      cwd: home,
      encoding: "utf8",
      env: {...process.env, COMMONS_HOME: home},
    },
  );
  if (result.error) throw result.error;
  return {
    exitCode: result.status,
    stderr: result.stderr,
    stdout: result.stdout,
  };
}

function invokeJson<T = Record<string, unknown>>(
  runtimeValue: Runtime,
  home: string,
  ...argv: string[]
): T {
  const result = invoke(runtimeValue, home, ...argv);
  if (result.exitCode !== 0) {
    throw new Error(
      `${runtimeValue.label} CLI failed (${String(result.exitCode)}): ${result.stdout}\n${result.stderr}`,
    );
  }
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as T;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

const matrixDescribe = pythonCli ? describe : describe.skip;

matrixDescribe("Python 0.4 and TypeScript local process interoperability", () => {
  it("alternates writers against one SQLite database and filesystem Board", () => {
    const home = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const python = runtime("python");
    const typescript = runtime("typescript");

    expect(invokeJson(python, home, "user", "set", "--name", "Sergio")).toMatchObject({
      configured: true,
      name: "Sergio",
      slug: "sergio",
    });
    expect(invokeJson(typescript, home, "user", "show")).toMatchObject({
      configured: true,
      name: "Sergio",
      slug: "sergio",
    });

    const pythonAgent = invokeJson(
      python,
      home,
      "agent",
      "register",
      "--runtime",
      "claude-code",
      "--name",
      "python-holder",
    );
    const typescriptAgent = invokeJson(
      typescript,
      home,
      "agent",
      "register",
      "--runtime",
      "codex",
      "--name",
      "typescript-contender",
    );
    const pythonAgentId = String(pythonAgent["agent_id"]);
    const typescriptAgentId = String(typescriptAgent["agent_id"]);
    expect(invokeJson<unknown[]>(python, home, "agent", "list")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({agent_id: pythonAgentId}),
        expect.objectContaining({agent_id: typescriptAgentId}),
      ]),
    );
    expect(invokeJson<unknown[]>(typescript, home, "agent", "list")).toHaveLength(2);

    expect(
      invokeJson(python, home, "resource", "alias", "add", "staging", "env:matrix/staging"),
    ).toEqual({alias: "staging", canonical_id: "env:matrix/staging"});
    expect(invokeJson(typescript, home, "resource", "show", "STAGING")).toMatchObject({
      canonical_id: "env:matrix/staging",
      aliases: [{alias: "staging", canonical_id: "env:matrix/staging"}],
    });

    const firstLease = invokeJson(
      python,
      home,
      "lease",
      "acquire",
      "env:matrix/staging",
      "--mode",
      "exclusive",
      "--ttl",
      "30m",
      "--reason",
      "Python deploy",
      "--agent",
      pythonAgentId,
    );
    expect(firstLease).toMatchObject({
      holder_agent_id: pythonAgentId,
      fencing_epoch: 1,
      resource_id: "env:matrix/staging",
    });
    expect(invokeJson<unknown[]>(typescript, home, "lease", "active")).toEqual([
      expect.objectContaining({lease_id: firstLease["lease_id"], fencing_epoch: 1}),
    ]);

    const denied = invoke(
      typescript,
      home,
      "lease",
      "acquire",
      "STAGING",
      "--mode",
      "exclusive",
      "--agent",
      typescriptAgentId,
    );
    expect(denied.exitCode).toBe(2);
    expect(denied.stderr).toBe("");
    expect(JSON.parse(denied.stdout)).toMatchObject({
      error_code: "policy_denied",
      error_source: "commons-policy",
      details: {
        holder_agent_id: pythonAgentId,
        holder_lease_id: firstLease["lease_id"],
      },
    });
    expect(invokeJson(python, home, "lease", "conflicts", "staging", "--mode", "exclusive"))
      .toMatchObject({
        conflicts: [expect.objectContaining({lease_id: firstLease["lease_id"]})],
      });

    const staleTypescriptRenewal = invoke(
      typescript,
      home,
      "lease",
      "renew",
      String(firstLease["lease_id"]),
      "--ttl",
      "2h",
      "--agent",
      pythonAgentId,
      "--fencing-epoch",
      "2",
    );
    expect(staleTypescriptRenewal.exitCode).toBe(2);
    expect(JSON.parse(staleTypescriptRenewal.stdout)).toMatchObject({
      error_code: "stale_fencing_epoch",
      error_source: "commons-policy",
    });
    expect(
      invokeJson(
        typescript,
        home,
        "lease",
        "renew",
        String(firstLease["lease_id"]),
        "--ttl",
        "2h",
        "--agent",
        pythonAgentId,
        "--fencing-epoch",
        "1",
      ),
    ).toMatchObject({ok: true, lease_id: firstLease["lease_id"]});
    expect(
      invokeJson(
        python,
        home,
        "lease",
        "release",
        String(firstLease["lease_id"]),
        "--agent",
        pythonAgentId,
        "--fencing-epoch",
        "1",
      ),
    ).toEqual({ok: true, lease_id: firstLease["lease_id"]});

    const successor = invokeJson(
      typescript,
      home,
      "lease",
      "acquire",
      "staging",
      "--mode",
      "exclusive",
      "--agent",
      typescriptAgentId,
    );
    expect(successor).toMatchObject({
      holder_agent_id: typescriptAgentId,
      fencing_epoch: 2,
      resource_id: "staging",
    });
    expect(invokeJson(python, home, "resource", "show", "env:matrix/staging")).toMatchObject({
      leases: expect.arrayContaining([
        expect.objectContaining({lease_id: successor["lease_id"], fencing_epoch: 2}),
      ]),
    });
    const stalePythonRelease = invoke(
      python,
      home,
      "lease",
      "release",
      String(successor["lease_id"]),
      "--agent",
      typescriptAgentId,
      "--fencing-epoch",
      "1",
    );
    expect(stalePythonRelease.exitCode).toBe(2);
    expect(JSON.parse(stalePythonRelease.stdout)).toMatchObject({
      error_code: "policy_denied",
      error_source: "commons-policy",
    });
    expect(
      invokeJson(
        python,
        home,
        "lease",
        "force-release",
        String(successor["lease_id"]),
        "--reason",
        "Compatibility fixture cleanup",
        "--agent",
        pythonAgentId,
      ),
    ).toEqual({
      ok: true,
      lease_id: successor["lease_id"],
      reason: "Compatibility fixture cleanup",
    });
    expect(invokeJson<unknown[]>(typescript, home, "lease", "list", "--active")).toEqual([]);

    expect(
      JSON.parse(
        readFileSync(join(paths.board, "leases", `${String(successor["lease_id"])}.json`), "utf8"),
      ),
    ).toMatchObject({state: "force_released", fencing_epoch: 2});
    expect(JSON.parse(readFileSync(join(paths.board, "status.json"), "utf8"))).toMatchObject({
      active_leases: [],
    });
    const auditTypes = readFileSync(join(paths.board, "audit", "events.jsonl"), "utf8")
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

    const database = new Database(paths.localDatabase, {readonly: true});
    expect(database.prepare("SELECT COUNT(*) AS count FROM agents").get()).toEqual({count: 2});
    expect(
      database
        .prepare("SELECT alias, canonical_id FROM resource_aliases ORDER BY alias")
        .all(),
    ).toEqual([{alias: "staging", canonical_id: "env:matrix/staging"}]);
    expect(
      database
        .prepare("SELECT fencing_epoch, state FROM leases ORDER BY fencing_epoch")
        .all(),
    ).toEqual([
      {fencing_epoch: 1, state: "released"},
      {fencing_epoch: 2, state: "force_released"},
    ]);
    database.close();
  });
});
