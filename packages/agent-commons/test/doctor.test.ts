import Database from "better-sqlite3";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {spawnSync} from "node:child_process";
import {pathToFileURL} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import type {CliIo} from "../src/cli/index.js";
import type {DoctorReport} from "../src/diagnostics/index.js";
import type {RelayServer} from "../src/relay/index.js";
import {
  m7CreateCommonsPaths as createCommonsPaths,
  m7CreateRelayServer as createRelayServer,
  m7OpenRemoteSubscriptionStore as openRemoteSubscriptionStore,
  m7RenderDoctorReport as renderDoctorReport,
  m7ResolveSqliteBackupGeneration as resolveSqliteBackupGeneration,
  m7RunCli as runCli,
  typescriptCli,
} from "./m7-candidate-runtime.js";

const pythonCli = process.env["COMMONS_PYTHON_CLI"];
const temporaryDirectories: string[] = [];
const relayServers: RelayServer[] = [];

interface Invocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-doctor-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function invocation(environment: Record<string, string>, cwd: string) {
  return async (...argv: string[]): Promise<Invocation> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
    };
    const exitCode = await runCli(argv, {environment, cwd, io});
    return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
  };
}

function parseReport(value: string): DoctorReport {
  return JSON.parse(value) as DoctorReport;
}

function asRecord(value: unknown): Record<string, unknown> {
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  throw new TypeError("expected an object");
}

afterEach(async () => {
  await Promise.all(relayServers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Commons doctor", () => {
  it("exposes command-level help without touching state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const invoke = invocation({COMMONS_HOME: home, PATH: ""}, root);

    const result = await invoke("doctor", "--help");
    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    expect(result.stdout).toContain(
      "usage: commons doctor [-h] [--fix] [--project-dir PROJECT_DIR] [--strict]",
    );
    expect(result.stdout).toContain("-h, --help");
    expect(result.stdout).toContain("--strict");
    expect(existsSync(home)).toBe(false);
  });

  it("sanitizes terminal control characters in human-readable output", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: join(root, "commons-home"), PATH: ""}, workspace);
    const diagnosed = await invoke("doctor", "--json");
    const report = parseReport(diagnosed.stdout);
    report.ok = false;
    report.remotes.selected = "team\u001b]8;;https://example.test\u0007";
    report.errors = ["bad\u001b[31merror"];

    const rendered = renderDoctorReport(report);

    expect(rendered).not.toContain("\u001b");
    expect(rendered).not.toContain("\u0007");
    expect(rendered).toContain("bad\\x1b[31merror");
  });

  it("inspects a fresh unknown workspace without creating Commons state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);

    const result = await invoke("doctor", "--project-dir", workspace, "--json");

    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    const report = parseReport(result.stdout);
    expect(report).toMatchObject({
      ok: true,
      mode: "filesystem-first",
      mcp_required: false,
      package: {
        name: "agent-commons",
        version: "0.5.0-alpha.3",
        node: {supported: true},
      },
      scope: {mode: "unknown", needs_user_decision: true},
      db: {
        path: join(home, "state", "commons.db"),
        exists: false,
        migration_required: false,
      },
      board: {path: join(home, "board"), exists: false, required: false},
      daemon: {required: false, checked: false},
      cli: {shim_path: join(home, "bin", "commons"), shim_exists: false},
      relay_db: {path: join(home, "relay", "relay.db"), exists: false},
      connectivity: {attempted: false, reason: "scope_unknown"},
      errors: [],
      repaired: [],
    });
    expect(report.runtimes).toMatchObject({
      codex: {command: "codex", available: false},
      claude: {command: "claude", available: false},
      cline: {command: "cline", available: false},
    });
    expect(report.runtime_adapters).toMatchObject({
      codex: {configured: false, identity_hint: false},
      claude: {configured: false},
      cline: {configured: false},
    });
    expect(report.paths).toMatchObject({
      artifacts: {path: join(home, "artifacts")},
      runtime_tests: {path: join(home, "runtime-tests")},
      relay: {path: join(home, "relay")},
      logs: {path: join(home, "logs")},
      bin: {path: join(home, "bin")},
      relay_database: {path: join(home, "relay", "relay.db")},
      remote_subscriptions: {path: join(home, "state", "remote-subscriptions.db")},
      daemon_pid: {path: join(home, "commonsd.pid")},
      daemon_token: {path: join(home, "commonsd.token")},
    });
    expect(existsSync(home)).toBe(false);
    expect(existsSync(userHome)).toBe(false);

    const human = await invoke("doctor", "--project-dir", workspace);
    expect(human).toMatchObject({exitCode: 0, stderr: ""});
    expect(human.stdout).toContain("Commons doctor: OK\n");
    expect(human.stdout).toContain("Scope: unknown\n");
    expect(human.stdout).toContain("Remote subscriptions: not configured\n");
    expect(human.stdout.match(/^Local database:/gmu)).toHaveLength(1);
    expect(human.stdout).toContain("Warnings:\n");
    expect(existsSync(home)).toBe(false);
  });

  it("does not report a runtime identity hint as an installed lifecycle adapter", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation(
      {
        COMMONS_HOME: join(root, "commons-home"),
        COMMONS_AGENT_RUNTIME: "codex",
        PATH: "",
      },
      workspace,
    );

    const result = await invoke("doctor", "--json");
    const report = parseReport(result.stdout);

    expect(report.runtime_adapters).toMatchObject({
      codex: {
        configured: false,
        installed: false,
        identity_hint: true,
        identity_status: "available",
        identity_source: "COMMONS_AGENT_RUNTIME",
        status: "available",
      },
    });
  });

  it("reports an unsupported runtime hint without exposing its value", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation(
      {
        COMMONS_HOME: join(root, "commons-home"),
        COMMONS_AGENT_RUNTIME: "private-unknown-runtime",
        PATH: "",
      },
      workspace,
    );

    const report = parseReport((await invoke("doctor", "--json")).stdout);

    expect(report.runtime_adapters.codex).toMatchObject({
      configured: false,
      identity_hint: false,
      identity_status: "invalid",
      status: "available",
    });
    expect(report.warnings).toContain(
      "COMMONS_AGENT_RUNTIME is not a supported adapter identity; automatic registration will use custom",
    );
    expect(JSON.stringify(report)).not.toContain("private-unknown-runtime");
  });

  it("reports an installed Codex lifecycle adapter separately from the Skill", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const userHome = join(root, "user-home");
    mkdirSync(workspace);
    const invoke = invocation(
      {COMMONS_HOME: join(root, "commons-home"), HOME: userHome, PATH: ""},
      workspace,
    );

    expect((await invoke(
      "runtime", "install", "--target", "codex", "--scope", "user", "--json",
    )).exitCode).toBe(0);
    const report = parseReport((await invoke("doctor", "--json")).stdout);

    expect(report.runtime_adapters.codex).toMatchObject({
      configured: true,
      installed: true,
      status: "available",
      enforcement: "configured-lifecycle-hooks",
      execution_status: "configured_unverified",
      trust_status: "required_unverified",
      hook_scope: "user",
      hook_path: join(userHome, ".codex", "hooks.json"),
      up_to_date: true,
      requires_trust: true,
    });
    expect(report.warnings).toContain(
      `Commons Codex hooks are configured at ${join(userHome, ".codex", "hooks.json")}, but Codex trust, enablement, and execution are not verifiable from hooks.json; review /hooks in Codex`,
    );
  });

  it("reports Claude Code hooks, explicit config directories, and disabled execution honestly", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const userHome = join(root, "user-home");
    const claudeConfig = join(root, "isolated-claude-config");
    mkdirSync(workspace);
    const invoke = invocation(
      {
        COMMONS_HOME: join(root, "commons-home"),
        HOME: userHome,
        CLAUDE_CONFIG_DIR: claudeConfig,
        PATH: "",
      },
      workspace,
    );

    expect((await invoke(
      "runtime", "install", "--target", "claude-code", "--scope", "user", "--json",
    )).exitCode).toBe(0);
    const settingsPath = join(claudeConfig, "settings.json");
    let report = parseReport((await invoke("doctor", "--json")).stdout);
    expect(report.runtime_adapters.claude).toMatchObject({
      configured: true,
      installed: true,
      status: "available",
      enforcement: "configured-lifecycle-hooks",
      execution_status: "configured_unverified",
      trust_status: "not_applicable",
      hook_scope: "user",
      hook_path: settingsPath,
      up_to_date: true,
      requires_trust: false,
      disabled_by: [],
    });
    expect(report.warnings).toContain(
      `Commons Claude Code hooks are configured at ${settingsPath}, but execution is not verifiable from settings.json; review /hooks in Claude Code`,
    );
    const human = await invoke("doctor");
    expect(human.stdout).toContain(
      "Claude Code lifecycle hooks: user scope, current, execution unverified",
    );

    const projectSettings = join(workspace, ".claude", "settings.json");
    mkdirSync(join(workspace, ".claude"), {recursive: true});
    writeFileSync(projectSettings, '{"disableAllHooks":true}\n');
    report = parseReport((await invoke("doctor", "--json")).stdout);
    expect(report.runtime_adapters.claude).toMatchObject({
      configured: true,
      execution_status: "configured_disabled",
      up_to_date: true,
      disabled_by: [projectSettings],
    });
    expect(report.warnings).toContain(
      `Commons Claude Code hooks are configured at ${settingsPath}, but disableAllHooks is true in ${projectSettings}; enable hooks in Claude Code before relying on automatic coordination`,
    );
  });

  it("reports Cline hooks, explicit config directories, and the host fail-open limitation", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const userHome = join(root, "user-home");
    const clineConfig = join(root, "isolated-cline-config");
    mkdirSync(workspace);
    const invoke = invocation(
      {
        COMMONS_HOME: join(root, "commons-home"),
        HOME: userHome,
        CLINE_DIR: clineConfig,
        PATH: "",
      },
      workspace,
    );

    expect((await invoke(
      "runtime", "install", "--target", "cline", "--scope", "user", "--json",
    )).exitCode).toBe(0);
    const report = parseReport((await invoke("doctor", "--json")).stdout);
    expect(report.runtime_adapters.cline).toMatchObject({
      configured: true,
      installed: true,
      status: "available",
      enforcement: "configured-lifecycle-hooks",
      execution_status: "configured_unverified",
      trust_status: "not_applicable",
      hook_scope: "user",
      hook_path: join(clineConfig, "hooks"),
      up_to_date: true,
      requires_trust: false,
    });
    expect(report.warnings).toContain(
      `Commons Cline hooks are configured at ${join(clineConfig, "hooks")}, but Cline continues when a hook process cannot start, times out, or returns invalid JSON; verify a real protected tool denial before relying on enforcement`,
    );
    const human = await invoke("doctor");
    expect(human.stdout).toContain(
      "Cline lifecycle hooks: user scope, current, execution and host fail-closed behavior unverified",
    );

    const projectHooks = join(workspace, ".cline", "hooks");
    mkdirSync(projectHooks, {recursive: true});
    const conflict = join(projectHooks, "PreToolUse.mjs");
    writeFileSync(conflict, "// project-owned hook\n");
    const conflicted = parseReport((await invoke("doctor", "--json")).stdout);
    expect(conflicted.warnings).toContain(
      `Commons Cline hook filenames conflict with another integration: ${conflict}`,
    );
  });

  it("reports duplicate user and project runtime configuration for every supported host", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const userHome = join(root, "user-home");
    const claudeConfig = join(root, "claude-config");
    const clineConfig = join(root, "cline-config");
    mkdirSync(workspace);
    const invoke = invocation(
      {
        COMMONS_HOME: join(root, "commons-home"),
        HOME: userHome,
        CLAUDE_CONFIG_DIR: claudeConfig,
        CLINE_DIR: clineConfig,
        PATH: "",
      },
      workspace,
    );

    for (const target of ["codex", "claude-code", "cline"] as const) {
      expect((await invoke(
        "runtime", "install", "--target", target, "--scope", "user", "--json",
      )).exitCode).toBe(0);
      expect((await invoke(
        "runtime", "install", "--target", target, "--scope", "project", "--json",
      )).exitCode).toBe(0);
    }

    const report = parseReport((await invoke("doctor", "--json")).stdout);
    expect(report.warnings).toEqual(expect.arrayContaining([
      "Commons Codex runtime hooks are installed at both user and project scope",
      "Commons Claude Code runtime hooks are installed at both user and project scope",
      "Commons Cline runtime hooks are installed at both user and project scope",
    ]));
  });

  it("validates scope before --fix writes or migrates state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, ".commons"), {recursive: true});
    writeFileSync(join(workspace, ".commons", "project.toml"), "not valid = [toml\n", "utf8");
    const invoke = invocation({COMMONS_HOME: home, PATH: ""}, workspace);

    const result = await invoke("doctor", "--fix", "--json");

    expect(result.exitCode).toBe(1);
    expect(existsSync(home)).toBe(false);
  });

  it("creates and verifies local fallback state only with explicit --fix", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);
    expect(
      (
        await invoke(
          "scope",
          "enroll",
          "--workspace",
          workspace,
          "--mode",
          "local",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);

    const result = await invoke("doctor", "--fix", "--project-dir", workspace, "--json");

    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    const report = parseReport(result.stdout);
    expect(report).toMatchObject({
      ok: true,
      scope: {mode: "local"},
      db: {
        exists: true,
        schema_version: 1,
        supported_schema_version: 1,
        typescript_schema_version: 1,
        supported_typescript_schema_version: 1,
        migration_required: false,
        integrity_check: "ok",
      },
      board: {exists: true, required: true, status_file_exists: true},
      connectivity: {attempted: false, reason: "local_scope"},
      backups: {},
    });
    expect(report.repaired).toEqual([
      "initialized local state and synchronized filesystem Board",
      `ensured private Commons config at ${join(home, "config.toml")}`,
    ]);
    expect(Object.values(asRecord(asRecord(report.board)["subdirs"]))).not.toContain(false);
    expect(statSync(join(home, "config.toml")).mode & 0o777).toBe(0o600);
    expect(statSync(join(home, "state", "commons.db")).mode & 0o777).toBe(0o600);
  });

  it("reports pending and unsupported migrations without mutating schema metadata", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: home, HOME: join(root, "user-home"), PATH: ""}, workspace);
    expect(
      (
        await invoke(
          "scope",
          "enroll",
          "--workspace",
          workspace,
          "--mode",
          "local",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect((await invoke("doctor", "--fix", "--json")).exitCode).toBe(0);
    const databasePath = join(home, "state", "commons.db");
    const database = new Database(databasePath);
    database
      .prepare("DELETE FROM schema_meta WHERE key = 'typescript_schema_version'")
      .run();
    database.close();

    const pending = await invoke("doctor", "--json");
    expect(pending.exitCode).toBe(0);
    const pendingReport = parseReport(pending.stdout);
    expect(pendingReport.ok).toBe(true);
    expect(pendingReport.db).toMatchObject({
      typescript_schema_version: null,
      migration_required: true,
    });
    const unchanged = new Database(databasePath, {readonly: true});
    expect(
      unchanged
        .prepare("SELECT value FROM schema_meta WHERE key = 'typescript_schema_version'")
        .pluck()
        .get(),
    ).toBeUndefined();
    unchanged.close();

    const repaired = await invoke("doctor", "--fix", "--json");
    const repairedReport = parseReport(repaired.stdout);
    const backupPath = asRecord(repairedReport.backups)["local_database"];
    expect(typeof backupPath).toBe("string");
    expect(statSync(String(backupPath)).mode & 0o777).toBe(0o600);
    expect(repairedReport.repaired).toEqual(
      expect.arrayContaining([expect.stringContaining("backed up local database to")]),
    );
    const backup = new Database(
      resolveSqliteBackupGeneration(String(backupPath)).generation_path,
      {readonly: true},
    );
    expect(
      backup
        .prepare("SELECT value FROM schema_meta WHERE key = 'typescript_schema_version'")
        .pluck()
        .get(),
    ).toBeUndefined();
    backup.close();
    const migrated = new Database(databasePath, {readonly: true});
    expect(
      migrated
        .prepare("SELECT value FROM schema_meta WHERE key = 'typescript_schema_version'")
        .pluck()
        .get(),
    ).toBe("1");
    migrated.close();

    const newer = new Database(databasePath);
    newer
      .prepare("UPDATE schema_meta SET value = '999' WHERE key = 'typescript_schema_version'")
      .run();
    newer.close();
    const unsupported = await invoke("doctor", "--json");
    const unsupportedReport = parseReport(unsupported.stdout);
    expect(unsupported.exitCode).toBe(0);
    expect(unsupportedReport.ok).toBe(false);
    expect(unsupportedReport.db).toMatchObject({
      typescript_schema_version: 999,
      compatible: false,
    });
    expect(unsupportedReport.errors).toEqual(
      expect.arrayContaining([
        "TypeScript extension schema 999 is newer than supported schema 1",
      ]),
    );
  });

  it("reports the current Relay database shape without mutating it", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const relay = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: home}),
      token: "fixture-secret",
    });
    relayServers.push(relay);
    await relay.listen({host: "127.0.0.1", port: 0});
    await relay.close();
    relayServers.pop();
    const databasePath = join(home, "relay", "relay.db");
    const before = statSync(databasePath).mtimeMs;
    const invoke = invocation({COMMONS_HOME: home, PATH: ""}, workspace);

    const result = await invoke("doctor", "--json");
    const report = parseReport(result.stdout);

    expect(report.relay_db).toMatchObject({
      path: databasePath,
      exists: true,
      compatible: true,
      migration_required: false,
      integrity_check: "ok",
    });
    expect(statSync(databasePath).mtimeMs).toBe(before);
  });

  it.runIf(process.platform !== "win32")(
    "continues structured diagnosis when an installed Skill cannot be read",
    async () => {
      const root = makeTemporaryDirectory();
      const home = join(root, "commons-home");
      const userHome = join(root, "user-home");
      const workspace = join(root, "workspace");
      const skill = join(userHome, ".agents", "skills", "commons", "SKILL.md");
      mkdirSync(join(userHome, ".agents", "skills", "commons"), {recursive: true});
      mkdirSync(workspace);
      writeFileSync(skill, "private\n", {mode: 0o600});
      chmodSync(skill, 0o000);
      const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);

      const result = await invoke("doctor", "--json");
      chmodSync(skill, 0o600);

      expect(result.exitCode).toBe(0);
      const report = parseReport(result.stdout);
      expect(report.ok).toBe(false);
      expect(report.errors).toEqual(
        expect.arrayContaining([expect.stringContaining("unable to hash codex user Commons Skill")]),
      );
    },
  );

  it("checks an enrolled remote through real Relay HTTP without creating local state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "client-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const relay = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(relay);
    const address = await relay.listen({host: "127.0.0.1", port: 0});
    const environment = {
      COMMONS_HOME: home,
      HOME: userHome,
      PATH: "",
      TEAM_RELAY_TOKEN: "fixture-secret",
      HTTP_PROXY: "not-a-url",
      NO_PROXY: "",
    };
    const invoke = invocation(environment, workspace);
    expect(
      (
        await invoke(
          "remote",
          "add",
          "default",
          "--url",
          address.url,
          "--token-env",
          "TEAM_RELAY_TOKEN",
          "--project",
          "fixture",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await invoke(
          "scope",
          "enroll",
          "--workspace",
          workspace,
          "--mode",
          "remote",
          "--remote",
          "default",
          "--project",
          "fixture",
          "--json",
        )
      ).exitCode,
    ).toBe(0);

    const result = await invoke("doctor", "--project-dir", workspace, "--json");

    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    const report = parseReport(result.stdout);
    expect(report).toMatchObject({
      ok: true,
      scope: {mode: "remote", remote: "default", project: "fixture"},
      remotes: {
        path: join(home, "remotes.json"),
        configured: 1,
        selected: "default",
        selected_project: "fixture",
        credential_available: true,
      },
      connectivity: {
        attempted: true,
        ok: true,
        remote: "default",
        project: "fixture",
        service: "commons-relay",
      },
      db: {exists: false},
      board: {exists: false, required: false},
      errors: [],
    });
    expect(readFileSync(join(home, "remotes.json"), "utf8")).not.toContain("fixture-secret");
    expect(existsSync(join(home, "state", "commons.db"))).toBe(false);
    expect(existsSync(join(home, "board"))).toBe(false);
  });

  it("requires a healthy daemon only when an enrolled remote has durable subscription targets", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "client-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const relay = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
      token: "fixture-secret",
    });
    relayServers.push(relay);
    const address = await relay.listen({host: "127.0.0.1", port: 0});
    const environment = {
      COMMONS_HOME: home,
      HOME: join(root, "user-home"),
      PATH: "",
      TEAM_RELAY_TOKEN: "fixture-secret",
      HTTP_PROXY: "not-a-url",
      NO_PROXY: "",
      COMMONS_DAEMON_PORT: "65534",
    };
    const invoke = invocation(environment, workspace);
    expect((await invoke(
      "remote",
      "add",
      "default",
      "--url",
      address.url,
      "--token-env",
      "TEAM_RELAY_TOKEN",
      "--project",
      "fixture",
      "--json",
    )).exitCode).toBe(0);
    expect((await invoke(
      "scope",
      "enroll",
      "--workspace",
      workspace,
      "--mode",
      "remote",
      "--remote",
      "default",
      "--project",
      "fixture",
      "--json",
    )).exitCode).toBe(0);
    const paths = createCommonsPaths(environment);
    const subscriptions = openRemoteSubscriptionStore({paths});
    subscriptions.upsertTarget({
      remote: "default",
      project: "fixture",
      subscriber: "agent_fixture",
      agent_id: "agent_fixture",
    });
    subscriptions.close();
    const before = statSync(paths.remoteSubscriptionDatabase).mtimeMs;

    const compatible = await invoke("doctor", "--project-dir", workspace, "--json");
    expect(compatible.exitCode).toBe(0);
    const report = parseReport(compatible.stdout);
    expect(report.ok).toBe(false);
    expect(report.daemon).toMatchObject({
      required: true,
      checked: true,
      subscription_targets: 1,
      pid_alive: false,
      http_healthy: false,
      subscriptions_capable: false,
      subscriptions_ready: false,
      subscription_error_code: "daemon_unhealthy",
    });
    expect(report.errors).toEqual(
      expect.arrayContaining([
        expect.stringContaining("durable remote subscriptions require a healthy Commons daemon"),
      ]),
    );
    expect(statSync(paths.remoteSubscriptionDatabase).mtimeMs).toBe(before);

    const strict = await invoke("doctor", "--project-dir", workspace, "--strict", "--json");
    expect(strict.exitCode).toBe(2);
    expect(parseReport(strict.stdout).ok).toBe(false);
  });

  it.runIf(process.platform !== "win32")(
    "reports a legacy Python executable shadowing the current npm CLI",
    () => {
      const root = makeTemporaryDirectory();
      const home = join(root, "commons-home");
      const userHome = join(root, "user-home");
      const workspace = join(root, "workspace");
      const legacyBin = join(root, "pipx", "venvs", "agent-commons", "bin");
      const npmBin = join(root, "npm-bin");
      mkdirSync(workspace);
      mkdirSync(legacyBin, {recursive: true});
      mkdirSync(npmBin);
      const legacy = join(legacyBin, "commons");
      writeFileSync(legacy, "#!/usr/bin/env python3\nfrom commons.cli import main\n", "utf8");
      chmodSync(legacy, 0o755);
      const compiledCli = typescriptCli;
      const npmCli = join(npmBin, "commons");
      writeFileSync(
        npmCli,
        `#!/usr/bin/env node\nimport(${JSON.stringify(pathToFileURL(compiledCli).href)}).catch((error) => { console.error(error); process.exitCode = 1; });\n`,
        "utf8",
      );
      chmodSync(npmCli, 0o755);

      const result = spawnSync(
        process.execPath,
        [npmCli, "doctor", "--project-dir", workspace, "--json"],
        {
          encoding: "utf8",
          env: {
            ...process.env,
            COMMONS_HOME: home,
            HOME: userHome,
            PATH: `${legacyBin}:${npmBin}`,
          },
        },
      );

      expect(result.status, result.stderr || result.stdout).toBe(0);
      const report = parseReport(result.stdout);
      expect(report.cli).toMatchObject({
        resolved_path: legacy,
        shadowed: true,
        legacy_python_paths: [legacy],
      });
      expect(asRecord(report.cli)["path_candidates"]).toHaveLength(2);
      expect(report.warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining("legacy Python Commons executable shadows the npm CLI"),
        ]),
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "fails closed on a broadly readable remote token file",
    async () => {
      const root = makeTemporaryDirectory();
      const home = join(root, "commons-home");
      const userHome = join(root, "user-home");
      const workspace = join(root, "workspace");
      const tokenFile = join(root, "relay.token");
      const urlPassword = ["relay", "password"].join("-");
      const urlToken = ["url", "secret"].join("-");
      const remoteUrl = new URL("http://relay-user@127.0.0.1:9/");
      remoteUrl.password = urlPassword;
      remoteUrl.searchParams.set(["to", "ken"].join(""), urlToken);
      mkdirSync(workspace);
      mkdirSync(home, {mode: 0o700});
      writeFileSync(tokenFile, "fixture-secret\n", {mode: 0o600});
      chmodSync(tokenFile, 0o644);
      writeFileSync(
        join(home, "remotes.json"),
        `${JSON.stringify({
          remotes: {
            default: {
              url: remoteUrl.toString(),
              token_env: "MISSING_RELAY_TOKEN",
              token_file: tokenFile,
              project: "fixture",
            },
          },
        })}\n`,
        {mode: 0o600},
      );
      const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);
      expect(
        (
          await invoke(
            "scope",
            "enroll",
            "--workspace",
            workspace,
            "--mode",
            "remote",
            "--remote",
            "default",
            "--project",
            "fixture",
            "--json",
          )
        ).exitCode,
      ).toBe(0);

      const result = await invoke("doctor", "--project-dir", workspace, "--json");

      expect(result.exitCode).toBe(0);
      const report = parseReport(result.stdout);
      expect(report.ok).toBe(false);
      expect(report.connectivity).toMatchObject({attempted: false, reason: "credentials_invalid"});
      expect(report.errors).toEqual(
        expect.arrayContaining([expect.stringContaining("token file permissions are too broad")]),
      );
      expect(report.remotes).toMatchObject({credential_available: false});
      expect(result.stdout).not.toContain("fixture-secret");
      expect(result.stdout).not.toContain(urlPassword);
      expect(result.stdout).not.toContain(urlToken);
    },
  );

  it.runIf(Boolean(pythonCli))(
    "matches shared side-effect-free fields from the frozen Python 0.4 doctor",
    async () => {
      const root = makeTemporaryDirectory();
      const workspace = join(root, "workspace");
      const pythonHome = join(root, "python-home");
      const typescriptHome = join(root, "typescript-home");
      mkdirSync(workspace);
      const sharedEnvironment = {
        ...process.env,
        COMMONS_USER_NAME: "Fixture User",
      };
      const python = spawnSync(
        pythonCli ?? "",
        ["doctor", "--project-dir", workspace, "--json"],
        {
          encoding: "utf8",
          env: {...sharedEnvironment, COMMONS_HOME: pythonHome},
        },
      );
      expect(python.status, python.stderr || python.stdout).toBe(0);
      const frozen = JSON.parse(python.stdout) as Record<string, unknown>;
      const invoke = invocation(
        {
          COMMONS_HOME: typescriptHome,
          COMMONS_USER_NAME: "Fixture User",
          HOME: join(root, "user-home"),
          PATH: process.env["PATH"] ?? "",
        },
        workspace,
      );
      const current = await invoke("doctor", "--project-dir", workspace, "--json");
      expect(current.exitCode, current.stderr || current.stdout).toBe(0);
      const rewritten = parseReport(current.stdout);

      expect(rewritten).toMatchObject({
        mode: frozen["mode"],
        mcp_required: frozen["mcp_required"],
        scope: {mode: asRecord(frozen["scope"])["mode"]},
        user: {
          configured: asRecord(frozen["user"])["configured"],
          slug: asRecord(frozen["user"])["slug"],
        },
        db: {exists: asRecord(frozen["db"])["exists"]},
        board: {
          exists: asRecord(frozen["board"])["exists"],
          required: asRecord(frozen["board"])["required"],
        },
        daemon: {required: asRecord(frozen["daemon"])["required"]},
        counts: frozen["counts"],
      });
      expect(existsSync(pythonHome)).toBe(false);
      expect(existsSync(typescriptHome)).toBe(false);
    },
  );
});
