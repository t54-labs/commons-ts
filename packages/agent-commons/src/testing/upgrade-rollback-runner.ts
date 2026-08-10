#!/usr/bin/env node
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {
  verifyReleaseCandidate,
  type VerifiedReleaseCandidate,
} from "./evidence-identity.js";

type JsonObject = Record<string, unknown>;

interface CandidateVersion {
  major: number;
  minor: number;
  patch: number;
  prerelease: Array<number | string>;
}

const baselineTarball = process.env["COMMONS_BASELINE_CANDIDATE_TARBALL"];
const currentTarball = process.env["COMMONS_RELEASE_CANDIDATE_TARBALL"];
const npmEntrypoint = process.env["npm_execpath"];
const maximumOutputBytes = 16 * 1024 * 1024;

function object(value: unknown, label: string): JsonObject {
  assert.ok(value && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as JsonObject;
}

function parseVersion(value: string): CandidateVersion {
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/u.exec(value);
  assert.ok(match?.[1] && match[2] && match[3], `unsupported candidate version: ${value}`);
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4]?.split(".").map((part) => /^\d+$/u.test(part) ? Number(part) : part) ?? [],
  };
}

export function compareCandidateVersions(leftValue: string, rightValue: string): number {
  const left = parseVersion(leftValue);
  const right = parseVersion(rightValue);
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] < right[key] ? -1 : 1;
  }
  if (left.prerelease.length === 0 || right.prerelease.length === 0) {
    if (left.prerelease.length === right.prerelease.length) return 0;
    return left.prerelease.length === 0 ? 1 : -1;
  }
  const length = Math.max(left.prerelease.length, right.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    const leftPart = left.prerelease[index];
    const rightPart = right.prerelease[index];
    if (leftPart === rightPart) continue;
    if (leftPart === undefined) return -1;
    if (rightPart === undefined) return 1;
    if (typeof leftPart === "number" && typeof rightPart === "string") return -1;
    if (typeof leftPart === "string" && typeof rightPart === "number") return 1;
    return leftPart < rightPart ? -1 : 1;
  }
  return 0;
}

function packageVersion(candidate: VerifiedReleaseCandidate): string {
  const match = /^agent-commons@(.+)$/u.exec(candidate.evidence.package);
  assert.ok(match?.[1], "candidate package identity is invalid");
  return match[1];
}

function safeEnvironment(home: string, commonsHome: string, prefix: string, npmCache: string): NodeJS.ProcessEnv {
  const allowed = new Set([
    "CI",
    "COLORTERM",
    "FORCE_COLOR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "NO_COLOR",
    "SHELL",
    "TERM",
    "TMP",
    "TMPDIR",
    "TZ",
  ]);
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([key]) => allowed.has(key) || key.startsWith("LC_")),
    ),
    COMMONS_HOME: commonsHome,
    HOME: home,
    PATH: [join(prefix, "bin"), dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
    USERPROFILE: home,
    XDG_CACHE_HOME: join(home, ".cache"),
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    npm_config_cache: npmCache,
    npm_config_prefix: prefix,
    npm_config_update_notifier: "false",
  };
}

function run(
  executable: string,
  argv: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): string {
  const result = spawnSync(executable, argv, {
    cwd,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: maximumOutputBytes,
    timeout: 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${executable} ${argv.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout;
}

function runJson(
  cli: string,
  argv: readonly string[],
  cwd: string,
  environment: NodeJS.ProcessEnv,
): JsonObject | unknown[] {
  return JSON.parse(run(process.execPath, [cli, ...argv, "--json"], cwd, environment)) as JsonObject | unknown[];
}

function installNpmPackage(
  tarball: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): void {
  assert.ok(npmEntrypoint, "npm_execpath is required for upgrade acceptance");
  const npxEntrypoint = join(dirname(npmEntrypoint), "npx-cli.js");
  assert.ok(existsSync(npxEntrypoint), "pinned npm installation omitted npx-cli.js");
  const version = run(
    process.execPath,
    [npxEntrypoint, "-y", "npm@11.19.0", "--version"],
    cwd,
    environment,
  ).trim();
  assert.equal(version, "11.19.0");
  run(
    process.execPath,
    [npxEntrypoint, "-y", "npm@11.19.0", "install", "--global", tarball, "--loglevel=error"],
    cwd,
    environment,
  );
}

function cliPath(prefix: string): string {
  const path = join(prefix, "lib", "node_modules", "agent-commons", "dist", "cli", "commons.js");
  assert.ok(existsSync(path), "global install omitted the Commons CLI");
  return path;
}

function installIntegrationFiles(
  cli: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): void {
  const skills = object(runJson(cli, ["install-skill", "--target", "all", "--scope", "user"], cwd, environment), "Skill report");
  assert.equal(skills["ok"], true);
  for (const target of ["codex", "claude-code", "cline"]) {
    const runtime = object(
      runJson(cli, ["runtime", "install", "--target", target, "--scope", "user"], cwd, environment),
      `${target} runtime report`,
    );
    assert.equal(runtime["ok"], true);
    assert.equal(runtime["configured"], true);
    assert.equal(runtime["up_to_date"], true);
  }
}

function uninstallIntegrationFiles(
  cli: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): void {
  for (const target of ["codex", "claude-code", "cline"]) {
    const runtime = object(
      runJson(cli, ["runtime", "uninstall", "--target", target, "--scope", "user"], cwd, environment),
      `${target} runtime uninstall`,
    );
    assert.equal(runtime["ok"], true);
    assert.equal(runtime["configured"], false);
  }
}

function assertVersion(
  cli: string,
  expected: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): void {
  const version = object(runJson(cli, ["version"], cwd, environment), "version report");
  assert.equal(version["version"], expected);
}

function doctorFix(
  cli: string,
  cwd: string,
  environment: NodeJS.ProcessEnv,
): JsonObject {
  const report = object(
    runJson(cli, ["doctor", "--fix", "--project-dir", cwd], cwd, environment),
    "Doctor report",
  );
  assert.equal(report["ok"], true);
  return report;
}

function listContainsId(value: JsonObject | unknown[], id: string): boolean {
  const entries = Array.isArray(value) ? value : value["tasks"];
  return Array.isArray(entries)
    && entries.some((entry) => object(entry, "task")["task_id"] === id);
}

async function main(): Promise<void> {
  assert.ok(baselineTarball, "COMMONS_BASELINE_CANDIDATE_TARBALL is required");
  assert.ok(currentTarball, "COMMONS_RELEASE_CANDIDATE_TARBALL is required");
  const baseline = verifyReleaseCandidate(resolve(baselineTarball));
  const current = verifyReleaseCandidate(resolve(currentTarball));
  const baselineVersion = packageVersion(baseline);
  const currentVersion = packageVersion(current);
  assert.ok(
    compareCandidateVersions(baselineVersion, currentVersion) < 0,
    "current candidate version must be newer than baseline",
  );
  const root = mkdtempSync(join(tmpdir(), "commons-upgrade-rollback-"));
  const home = join(root, "home");
  const commonsHome = join(root, "commons-home");
  const prefix = join(root, "prefix");
  const npmCache = join(root, "npm-cache");
  const workspace = join(root, "neutral-workspace");
  let succeeded = false;
  try {
    for (const directory of [home, commonsHome, prefix, npmCache, workspace]) {
      mkdirSync(directory, {mode: 0o700, recursive: true});
    }
    const environment = safeEnvironment(home, commonsHome, prefix, npmCache);
    const started = Date.now();
    installNpmPackage(baseline.path, workspace, environment);
    let cli = cliPath(prefix);
    assertVersion(cli, baselineVersion, workspace, environment);
    installIntegrationFiles(cli, workspace, environment);
    object(runJson(cli, ["user", "set", "--name", "Upgrade Adopter"], workspace, environment), "user report");
    object(
      runJson(cli, ["scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "work"], workspace, environment),
      "scope report",
    );
    doctorFix(cli, workspace, environment);
    const agent = object(
      runJson(cli, ["agent", "register", "--runtime", "codex", "--workspace", workspace, "--name", "upgrade-owner"], workspace, environment),
      "Agent registration",
    );
    const agentId = String(agent["agent_id"]);
    const baselineTask = object(
      runJson(cli, ["task", "create", "Baseline task", "--owner", agentId], workspace, environment),
      "baseline task",
    );
    const baselineTaskId = String(baselineTask["task_id"]);
    object(
      runJson(cli, ["plan", "publish", "--task", baselineTaskId, "--summary", "Created before TypeScript upgrade", "--agent", agentId], workspace, environment),
      "baseline plan",
    );
    const lease = object(
      runJson(cli, ["lease", "acquire", "git-branch:adopter/main", "--mode", "exclusive", "--ttl", "120m", "--agent", agentId, "--reason", "Upgrade persistence proof"], workspace, environment),
      "baseline lease",
    );
    const baselineBackup = doctorFix(cli, workspace, environment);
    assert.ok(typeof object(baselineBackup["backups"], "baseline backups")["local_database"] === "string");

    installNpmPackage(current.path, workspace, environment);
    cli = cliPath(prefix);
    assertVersion(cli, currentVersion, workspace, environment);
    installIntegrationFiles(cli, workspace, environment);
    const upgradedDoctor = doctorFix(cli, workspace, environment);
    assert.ok(typeof object(upgradedDoctor["backups"], "upgrade backups")["local_database"] === "string");
    assert.equal(listContainsId(runJson(cli, ["task", "list"], workspace, environment), baselineTaskId), true);
    const postUpgradeTask = object(
      runJson(cli, ["task", "create", "Post-upgrade task", "--owner", agentId], workspace, environment),
      "post-upgrade task",
    );
    const postUpgradeTaskId = String(postUpgradeTask["task_id"]);
    const audit = object(runJson(cli, ["audit", "verify"], workspace, environment), "upgrade audit");
    assert.equal(audit["ok"], true);

    uninstallIntegrationFiles(cli, workspace, environment);
    installNpmPackage(baseline.path, workspace, environment);
    cli = cliPath(prefix);
    assertVersion(cli, baselineVersion, workspace, environment);
    installIntegrationFiles(cli, workspace, environment);
    const rollbackDoctor = doctorFix(cli, workspace, environment);
    assert.equal(rollbackDoctor["ok"], true);
    const rollbackTasks = runJson(cli, ["task", "list"], workspace, environment);
    assert.equal(listContainsId(rollbackTasks, baselineTaskId), true);
    assert.equal(listContainsId(rollbackTasks, postUpgradeTaskId), true);
    const rollbackLease = (runJson(cli, ["lease", "list", "--active"], workspace, environment) as unknown[])
      .some((entry) => object(entry, "lease")["lease_id"] === lease["lease_id"]);
    assert.equal(rollbackLease, true);
    assert.equal(object(runJson(cli, ["audit", "verify"], workspace, environment), "rollback audit")["ok"], true);
    uninstallIntegrationFiles(cli, workspace, environment);
    succeeded = true;
    process.stdout.write(`${JSON.stringify({
      ok: true,
      baseline: `agent-commons@${baselineVersion}`,
      baseline_sha256: baseline.evidence.sha256,
      current: `agent-commons@${currentVersion}`,
      current_sha256: current.evidence.sha256,
      backup_generations: 3,
      persisted_tasks: 2,
      persisted_active_leases: 1,
      skill_refreshes: 3,
      runtime_adapter_refreshes: 9,
      sqlite_integrity: "ok",
      audit_integrity: "ok",
      elapsed_ms: Date.now() - started,
    })}\n`);
  } finally {
    rmSync(root, {force: true, recursive: true});
    assert.equal(succeeded, true, "upgrade/rollback acceptance did not complete");
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
