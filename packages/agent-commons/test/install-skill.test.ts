import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import type {DoctorReport} from "../src/diagnostics/index.js";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const canonicalSkill = join(packageRoot, "skill", "SKILL.md");
const canonicalClineRule = join(packageRoot, "skill", "cline-rule.md");
const temporaryDirectories: string[] = [];

interface Invocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface InstalledSkill {
  target: string;
  scope: string;
  path: string;
  rule_path?: string;
}

interface SkillInstallResult {
  ok: true;
  version: string;
  skill_sha256: string;
  installed: InstalledSkill[];
  duplicates: Array<{
    runtime: string;
    scope: string;
    canonical_path: string;
    path: string;
    same_content: boolean;
    kind: string;
  }>;
  cli: {
    shim_path: string;
    shim_exists: boolean;
  };
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-skill-test-"));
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

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("canonical Commons Skill", () => {
  it("is runtime-neutral, npm-native, and free of Python bootstrap instructions", () => {
    const skill = readFileSync(canonicalSkill, "utf8");
    const rule = readFileSync(canonicalClineRule, "utf8");

    expect(skill).toMatch(/^---\nname: commons\n/);
    expect(skill).toContain("npm install --global agent-commons");
    expect(skill).toContain("Codex, Claude Code, and Cline");
    expect(skill).toContain("COMMONS_AGENT_RUNTIME");
    expect(skill).toContain('SCOPE_JSON="$("$COMMONS_BIN" scope resolve');
    expect(skill).toContain("COMMONS_REGISTERED=false");
    expect(skill).toContain("suggested_handles");
    expect(skill).toContain("contact_code");
    expect(skill).toContain("scope resolve");
    expect(skill).toContain("remote inbox");
    expect(skill).toContain("remote lease list");
    expect(skill).toContain('AGENT_ID="$(printf \'%s\' "$LOCAL_AGENT_JSON"');
    expect(skill).toContain('agent heartbeat --agent "$AGENT_ID" --status busy');
    expect(skill).toContain('agent unregister "$AGENT_ID"');
    expect(skill).toContain('COMMONS_TASK_ID="$(printf \'%s\' "$COMMONS_TASK_JSON"');
    expect(skill).toContain("deploy staging --resource deploy-slot:example/staging");
    expect(skill).toContain("db migrate --resource db:example/staging");
    expect(skill).toContain("git push --resource git-branch:example/main");
    expect(skill).toContain("server restart --resource server:example/staging");
    expect(skill).toContain("No MCP server is required");
    expect(skill).not.toMatch(
      /\bpipx\b|\bPyPI\b|python3|commons\.cli|--runtime auto|--app |--database |--repo |--server /iu,
    );
    expect(rule).toContain("Commons preflight");
    expect(rule).toContain("commons scope resolve");
    expect(rule).toContain("does not provide passive wake-up");
    expect(skill.indexOf('COMMONS_REMOTE="')).toBeLessThan(
      skill.indexOf('remote status --remote "$COMMONS_REMOTE"'),
    );
    expect(skill.indexOf('COMMONS_TASK_ID="')).toBeLessThan(
      skill.indexOf('remote task update "$COMMONS_TASK_ID"'),
    );
  });

  it("supports the documented local Agent, task, plan, message, and completion lifecycle", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);

    expect((await invoke("user", "set", "--name", "Sergio", "--json")).exitCode).toBe(0);
    expect(
      (
        await invoke(
          "scope",
          "enroll",
          "--workspace",
          workspace,
          "--mode",
          "local",
          "--scope",
          "local",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect((await invoke("doctor", "--fix", "--project-dir", workspace, "--json")).exitCode).toBe(0);
    const registration = await invoke(
      "agent",
      "register",
      "--runtime",
      "codex",
      "--workspace",
      workspace,
      "--json",
    );
    const agentId = String((JSON.parse(registration.stdout) as Record<string, unknown>)["agent_id"]);
    expect(agentId).toMatch(/^agent_/u);
    expect(
      (await invoke("agent", "heartbeat", "--agent", agentId, "--status", "busy", "--json"))
        .exitCode,
    ).toBe(0);
    expect(
      (
        await invoke(
          "inbox",
          "--agent",
          agentId,
          "--unread-only",
          "--envelope",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    const creation = await invoke(
      "task",
      "create",
      "Validate local workflow",
      "--owner",
      agentId,
      "--json",
    );
    const taskId = String((JSON.parse(creation.stdout) as Record<string, unknown>)["task_id"]);
    expect(taskId).toMatch(/^task_/u);
    expect(
      (
        await invoke(
          "task",
          "claim",
          taskId,
          "--summary",
          "Validate local behavior and publish evidence.",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await invoke(
          "plan",
          "publish",
          "--task",
          taskId,
          "--summary",
          "Inspect state, acquire resources, and validate.",
          "--agent",
          agentId,
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await invoke(
          "msg",
          "broadcast",
          `PLAN [${taskId}]: Validate local workflow.`,
          "--sender",
          agentId,
          "--task",
          taskId,
          "--type",
          "plan",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect(
      (
        await invoke(
          "task",
          "complete",
          taskId,
          "--summary",
          "Implementation and tests passed.",
          "--json",
        )
      ).exitCode,
    ).toBe(0);
    expect((await invoke("agent", "unregister", agentId, "--json")).exitCode).toBe(0);
    expect(JSON.parse((await invoke("agent", "show", agentId, "--json")).stdout)).toMatchObject({
      agent_id: agentId,
      status: "offline",
    });
  });
});

describe("commons install-skill", () => {
  it("installs byte-identical global Skills for all runtimes without local state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);

    const result = await invoke("install-skill", "--target", "all", "--scope", "user", "--json");

    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    const installed = JSON.parse(result.stdout) as SkillInstallResult;
    expect(installed).toMatchObject({
      ok: true,
      version: "0.5.0-alpha.1",
      cli: {shim_path: join(home, "bin", "commons"), shim_exists: false},
    });
    expect(installed.skill_sha256).toMatch(/^[0-9a-f]{64}$/u);
    expect(installed.installed).toEqual([
      {target: "codex", scope: "user", path: join(userHome, ".agents", "skills", "commons")},
      {target: "claude", scope: "user", path: join(userHome, ".claude", "skills", "commons")},
      {
        target: "cline",
        scope: "user",
        path: join(userHome, ".cline", "skills", "commons"),
        rule_path: join(userHome, ".cline", "rules", "commons-bootstrap.md"),
      },
    ]);
    for (const item of installed.installed) {
      expect(readFileSync(join(item.path, "SKILL.md"))).toEqual(readFileSync(canonicalSkill));
      expect(statSync(join(item.path, "SKILL.md")).mode & 0o777).toBe(0o644);
    }
    expect(readFileSync(installed.installed[2]?.rule_path ?? "")).toEqual(
      readFileSync(canonicalClineRule),
    );
    expect(statSync(installed.installed[2]?.rule_path ?? "").mode & 0o777).toBe(0o644);
    expect(installed.duplicates).toEqual([
      expect.objectContaining({
        runtime: "cline",
        scope: "user",
        path: join(userHome, ".agents", "skills", "commons"),
        same_content: true,
        kind: "competing",
      }),
    ]);
    expect(existsSync(home)).toBe(false);

    const doctor = await invoke("doctor", "--json");
    const report = JSON.parse(doctor.stdout) as DoctorReport;
    expect(report.skills.codex.user_up_to_date).toBe(true);
    expect(report.skills.claude.user_up_to_date).toBe(true);
    expect(report.skills.cline.user_up_to_date).toBe(true);
    expect(report.skills.cline_rule.user_up_to_date).toBe(true);

    writeFileSync(installed.installed[2]?.rule_path ?? "", "stale\n", "utf8");
    const staleDoctor = await invoke("doctor", "--json");
    const staleReport = JSON.parse(staleDoctor.stdout) as DoctorReport;
    expect(staleReport.skills.cline_rule.user_up_to_date).toBe(false);
    expect(staleReport.warnings).toContain(
      "Cline user Commons bootstrap rule is outdated; run commons install-skill --target cline --scope user",
    );
  });

  it("installs project targets independently and preserves unrelated files", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    const codexDirectory = join(workspace, ".agents", "skills", "commons");
    const clineRules = join(workspace, ".cline", "rules");
    mkdirSync(codexDirectory, {recursive: true});
    mkdirSync(clineRules, {recursive: true});
    writeFileSync(join(codexDirectory, "NOTES.md"), "keep me\n", "utf8");
    writeFileSync(join(clineRules, "team-rule.md"), "keep me too\n", "utf8");
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);

    const both = await invoke(
      "install-skill",
      "--target",
      "both",
      "--scope",
      "project",
      "--project-dir",
      workspace,
      "--json",
    );
    const cline = await invoke(
      "install-skill",
      "--target",
      "cline",
      "--scope",
      "project",
      "--project-dir",
      workspace,
      "--json",
    );

    expect(both.exitCode).toBe(0);
    expect((JSON.parse(both.stdout) as SkillInstallResult).installed).toEqual([
      {target: "codex", scope: "project", path: codexDirectory},
      {
        target: "claude",
        scope: "project",
        path: join(workspace, ".claude", "skills", "commons"),
      },
    ]);
    expect(cline.exitCode).toBe(0);
    expect((JSON.parse(cline.stdout) as SkillInstallResult).installed).toEqual([
      {
        target: "cline",
        scope: "project",
        path: join(workspace, ".cline", "skills", "commons"),
        rule_path: join(workspace, ".cline", "rules", "commons-bootstrap.md"),
      },
    ]);
    expect(readFileSync(join(codexDirectory, "NOTES.md"), "utf8")).toBe("keep me\n");
    expect(readFileSync(join(clineRules, "team-rule.md"), "utf8")).toBe("keep me too\n");
    expect(existsSync(home)).toBe(false);
  });

  it("resolves a relative project directory from the CLI-selected working directory", async () => {
    const root = makeTemporaryDirectory();
    const cwd = join(root, "invocation-root");
    const workspace = join(cwd, "nested-workspace");
    mkdirSync(workspace, {recursive: true});
    const invoke = invocation({COMMONS_HOME: join(root, "home"), PATH: ""}, cwd);

    const result = await invoke(
      "install-skill",
      "--target",
      "codex",
      "--scope",
      "project",
      "--project-dir",
      "nested-workspace",
      "--json",
    );

    expect(result.exitCode).toBe(0);
    expect((JSON.parse(result.stdout) as SkillInstallResult).installed).toEqual([
      {
        target: "codex",
        scope: "project",
        path: join(workspace, ".agents", "skills", "commons"),
      },
    ]);
  });

  it("refreshes stale content and reports a legacy Codex user path", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const workspace = join(root, "workspace");
    const canonical = join(userHome, ".agents", "skills", "commons");
    const legacy = join(userHome, ".codex", "skills", "commons");
    mkdirSync(canonical, {recursive: true});
    mkdirSync(legacy, {recursive: true});
    mkdirSync(workspace);
    writeFileSync(join(canonical, "SKILL.md"), "stale\n", "utf8");
    writeFileSync(join(legacy, "SKILL.md"), "legacy\n", "utf8");
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, workspace);

    const result = await invoke("install-skill", "--target", "codex", "--scope", "user", "--json");

    expect(result.exitCode).toBe(0);
    const installed = JSON.parse(result.stdout) as SkillInstallResult;
    expect(readFileSync(join(canonical, "SKILL.md"))).toEqual(readFileSync(canonicalSkill));
    expect(readFileSync(join(legacy, "SKILL.md"), "utf8")).toBe("legacy\n");
    expect(installed.duplicates).toEqual([
      expect.objectContaining({
        runtime: "codex",
        scope: "user",
        canonical_path: canonical,
        path: legacy,
        same_content: false,
        kind: "legacy",
      }),
    ]);
    expect(readdirSync(canonical).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("keeps the both alias and accepts the claude-code target", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const invoke = invocation({COMMONS_HOME: join(root, "home"), HOME: join(root, "user"), PATH: ""}, workspace);

    const result = await invoke("install-skill", "--target", "claude-code", "--scope", "user", "--json");

    expect(result.exitCode).toBe(0);
    expect((JSON.parse(result.stdout) as SkillInstallResult).installed).toEqual([
      {
        target: "claude",
        scope: "user",
        path: join(root, "user", ".claude", "skills", "commons"),
      },
    ]);
  });

  it("rejects invalid targets through the public parser", async () => {
    const root = makeTemporaryDirectory();
    const invoke = invocation({COMMONS_HOME: join(root, "home"), PATH: ""}, root);

    const result = await invoke("install-skill", "--target", "other", "--json");

    expect(result.exitCode).toBe(2);
    expect(result.stdout).toBe("");
    expect(result.stderr).toContain("argument --target: invalid choice: 'other'");
  });

  it("renders command help without initializing Commons or Skill state", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const userHome = join(root, "user-home");
    const invoke = invocation({COMMONS_HOME: home, HOME: userHome, PATH: ""}, root);

    const result = await invoke("install-skill", "--help");

    expect(result).toMatchObject({exitCode: 0, stderr: ""});
    expect(result.stdout).toContain("usage: commons install-skill");
    expect(existsSync(home)).toBe(false);
    expect(existsSync(userHome)).toBe(false);
  });

  it.runIf(process.platform !== "win32")(
    "rejects a symlinked destination without touching its target",
    async () => {
      const root = makeTemporaryDirectory();
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      const destination = join(workspace, ".agents", "skills", "commons");
      mkdirSync(join(workspace, ".agents", "skills"), {recursive: true});
      mkdirSync(outside);
      writeFileSync(join(outside, "SKILL.md"), "outside\n", "utf8");
      symlinkSync(outside, destination);
      const invoke = invocation({COMMONS_HOME: join(root, "home"), PATH: ""}, workspace);

      const result = await invoke(
        "install-skill",
        "--target",
        "codex",
        "--scope",
        "project",
        "--json",
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({error_code: "unsafe_skill_destination"});
      expect(readFileSync(join(outside, "SKILL.md"), "utf8")).toBe("outside\n");
      expect(lstatSync(destination).isSymbolicLink()).toBe(true);
    },
  );

  it.runIf(process.platform !== "win32")(
    "rejects a symlinked destination ancestor without touching its target",
    async () => {
      const root = makeTemporaryDirectory();
      const workspace = join(root, "workspace");
      const outside = join(root, "outside");
      mkdirSync(workspace);
      mkdirSync(outside);
      symlinkSync(outside, join(workspace, ".agents"));
      const invoke = invocation({COMMONS_HOME: join(root, "home"), PATH: ""}, workspace);

      const result = await invoke(
        "install-skill",
        "--target",
        "codex",
        "--scope",
        "project",
        "--json",
      );

      expect(result.exitCode).toBe(1);
      expect(JSON.parse(result.stdout)).toMatchObject({
        error_code: "unsafe_skill_destination",
        details: {path: join(workspace, ".agents")},
      });
      expect(readdirSync(outside)).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "allows an explicitly selected home root that resolves through a symlink",
    async () => {
      const root = makeTemporaryDirectory();
      const realHome = join(root, "real-home");
      const linkedHome = join(root, "linked-home");
      const workspace = join(root, "workspace");
      mkdirSync(realHome);
      mkdirSync(workspace);
      symlinkSync(realHome, linkedHome);
      const invoke = invocation(
        {COMMONS_HOME: join(root, "commons-home"), HOME: linkedHome, PATH: ""},
        workspace,
      );

      const result = await invoke("install-skill", "--target", "codex", "--json");

      expect(result.exitCode).toBe(0);
      expect(readFileSync(join(realHome, ".agents", "skills", "commons", "SKILL.md"))).toEqual(
        readFileSync(canonicalSkill),
      );
    },
  );

  it.runIf(process.platform !== "win32")(
    "repairs canonical file modes during refresh",
    async () => {
      const root = makeTemporaryDirectory();
      const workspace = join(root, "workspace");
      const userHome = join(root, "user");
      const skill = join(userHome, ".agents", "skills", "commons", "SKILL.md");
      mkdirSync(join(userHome, ".agents", "skills", "commons"), {recursive: true});
      mkdirSync(workspace);
      writeFileSync(skill, "stale\n", {mode: 0o600});
      chmodSync(skill, 0o600);
      const invoke = invocation({COMMONS_HOME: join(root, "home"), HOME: userHome, PATH: ""}, workspace);

      expect((await invoke("install-skill", "--target", "codex", "--json")).exitCode).toBe(0);

      expect(statSync(skill).mode & 0o777).toBe(0o644);
    },
  );
});
