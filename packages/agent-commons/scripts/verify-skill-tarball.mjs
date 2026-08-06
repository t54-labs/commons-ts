import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync, spawnSync} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {delimiter, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-skill-tarball-"));
const npmBootstrapPrefix = join(temporaryRoot, "npm-prefix");
const npmCache = join(temporaryRoot, "npm-cache");
const npmHome = join(temporaryRoot, "npm-home");
const npmUserConfig = join(temporaryRoot, "empty-user-npmrc");
const npmGlobalConfig = join(temporaryRoot, "empty-global-npmrc");
mkdirSync(join(npmBootstrapPrefix, "lib"), {recursive: true});
mkdirSync(npmHome);
writeFileSync(npmUserConfig, "", {mode: 0o600});
writeFileSync(npmGlobalConfig, "", {mode: 0o600});

function isolatedEnvironment() {
  const sensitiveName = /(^|_)(AUTH|COOKIE|CREDENTIALS?|PASS(?:WORD|WD)?|PRIVATE_KEY|SECRET|TOKEN)(_|$)/iu;
  const blockedNames = new Set([
    "INIT_CWD",
    "NODE_OPTIONS",
    "NODE_PATH",
    "NODE_REPL_EXTERNAL_MODULE",
    "NODE_V8_COVERAGE",
  ]);
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => {
      const normalized = key.toLowerCase();
      return (
        !key.startsWith("COMMONS_") &&
        !blockedNames.has(key.toUpperCase()) &&
        !sensitiveName.test(key) &&
        (!normalized.startsWith("npm_") || normalized === "npm_execpath")
      );
    }),
  );
}

function minimalPath(...prefixes) {
  const systemPaths = process.platform === "win32" ? [] : ["/usr/local/bin", "/usr/bin", "/bin"];
  return [...prefixes, dirname(process.execPath), ...systemPaths].filter(Boolean).join(delimiter);
}

function npmCommand(args) {
  const npmExecPath = process.env.npm_execpath;
  const npxExecPath = npmExecPath ? join(dirname(npmExecPath), "npx-cli.js") : null;
  return npxExecPath && existsSync(npxExecPath)
    ? {file: process.execPath, args: [npxExecPath, "-y", "npm@11.19.0", ...args]}
    : {file: "npx", args: ["-y", "npm@11.19.0", ...args]};
}

function runNpm(args, cwd = packageRoot) {
  const command = npmCommand(args);
  return execFileSync(command.file, command.args, {
    cwd,
    encoding: "utf8",
    env: {
      ...isolatedEnvironment(),
      HOME: npmHome,
      PATH: minimalPath(),
      USERPROFILE: npmHome,
      npm_config_cache: npmCache,
      npm_config_globalconfig: npmGlobalConfig,
      npm_config_prefix: npmBootstrapPrefix,
      npm_config_userconfig: npmUserConfig,
    },
    maxBuffer: 16 * 1024 * 1024,
  });
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function runCommonsWithStatus(executable, args, environment, cwd, expectedStatus) {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    expectedStatus,
    `commons ${args.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function runCommons(executable, args, environment, cwd) {
  return runCommonsWithStatus(executable, args, environment, cwd, 0);
}

try {
  const packDirectory = join(temporaryRoot, "pack");
  const prefix = join(temporaryRoot, "prefix");
  const userHome = join(temporaryRoot, "user-home");
  const commonsHome = join(temporaryRoot, "commons-home");
  const workspace = join(temporaryRoot, "workspace");
  mkdirSync(packDirectory);
  mkdirSync(userHome);
  mkdirSync(workspace);

  const npmVersion = runNpm(["--version"]).trim();
  assert.equal(npmVersion, "11.19.0");
  const packResult = JSON.parse(
    runNpm(["pack", "--json", "--ignore-scripts", "--pack-destination", packDirectory]),
  );
  assert.equal(packResult.length, 1);
  const manifest = packResult[0];
  assert.equal(manifest.name, "agent-commons");
  assert.ok(manifest.files.some((file) => file.path === "skill/SKILL.md"));
  assert.ok(manifest.files.some((file) => file.path === "skill/cline-rule.md"));
  assert.ok(
    manifest.files.some((file) => file.path === "dist/cli/command-manifest.json"),
  );
  const tarball = join(packDirectory, manifest.filename);

  runNpm([
    "install",
    "--global",
    "--prefix",
    prefix,
    "--no-audit",
    "--no-fund",
    tarball,
  ]);

  const binDirectory = process.platform === "win32" ? prefix : join(prefix, "bin");
  const executable = join(binDirectory, process.platform === "win32" ? "commons.cmd" : "commons");
  const installedPackageCandidates = [
    join(prefix, "lib", "node_modules", "agent-commons"),
    join(prefix, "node_modules", "agent-commons"),
  ];
  const installedPackage = installedPackageCandidates.find((path) => existsSync(path));
  assert.ok(installedPackage, "the isolated global install did not contain agent-commons");
  const installedCommandManifest = JSON.parse(
    readFileSync(join(installedPackage, "dist", "cli", "command-manifest.json"), "utf8"),
  );
  assert.equal(installedCommandManifest.rows.length, 95);
  assert.equal(installedCommandManifest.extensions.length, 10);

  const environment = isolatedEnvironment();
  environment.HOME = userHome;
  environment.USERPROFILE = userHome;
  environment.COMMONS_HOME = commonsHome;
  environment.PATH = minimalPath(binDirectory);

  const version = runCommons(executable, ["version", "--json"], environment, workspace);
  assert.equal(version.version, manifest.version);
  assert.equal(existsSync(commonsHome), false);

  const installed = runCommons(
    executable,
    ["install-skill", "--target", "all", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(installed.installed.length, 3);
  assert.equal(existsSync(commonsHome), false);

  const packagedSkill = join(installedPackage, "skill", "SKILL.md");
  const packagedRule = join(installedPackage, "skill", "cline-rule.md");
  for (const location of installed.installed) {
    assert.equal(sha256(join(location.path, "SKILL.md")), sha256(packagedSkill));
  }
  const cline = installed.installed.find((location) => location.target === "cline");
  assert.ok(cline?.rule_path);
  assert.equal(sha256(cline.rule_path), sha256(packagedRule));

  const doctor = runCommons(executable, ["doctor", "--json"], environment, workspace);
  assert.equal(
    doctor.ok,
    true,
    `isolated Doctor failed: ${JSON.stringify({errors: doctor.errors, warnings: doctor.warnings})}`,
  );
  assert.equal(doctor.skills.codex.user_up_to_date, true);
  assert.equal(doctor.skills.claude.user_up_to_date, true);
  assert.equal(doctor.skills.cline.user_up_to_date, true);
  assert.equal(doctor.skills.cline_rule.user_up_to_date, true);
  assert.equal(existsSync(commonsHome), false);

  const testEnvironment = {...environment, COMMONS_USER_NAME: "Package Tester"};
  const e2e = runCommons(
    executable,
    [
      "test",
      "e2e",
      "--scenario",
      "all",
      "--agents",
      "codex,claude-code",
      "--isolated",
      "--strict",
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  assert.equal(e2e.ok, true);
  assert.equal(e2e.results.length, 6);
  const runtime = runCommons(
    executable,
    ["test", "runtime", "prepare", "--project-dir", workspace, "--json"],
    testEnvironment,
    workspace,
  );
  assert.match(runtime.run_id, /^runtime_[0-9a-f]{16}$/u);
  assert.equal(existsSync(runtime.prompt_paths.agent_a), true);
  assert.equal(existsSync(runtime.prompt_paths.agent_b), true);
  const incomplete = runCommons(
    executable,
    ["test", "runtime", "verify", runtime.run_id, "--json"],
    testEnvironment,
    workspace,
  );
  assert.equal(incomplete.ok, false);

  const [fixtureA, fixtureB] = runtime.agents;
  const agentA = runCommons(
    executable,
    [
      "agent",
      "register",
      "--runtime",
      fixtureA.runtime,
      "--workspace",
      workspace,
      "--name",
      fixtureA.name,
      "--task",
      `Runtime smoke ${runtime.run_id}`,
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  const agentB = runCommons(
    executable,
    [
      "agent",
      "register",
      "--runtime",
      fixtureB.runtime,
      "--workspace",
      workspace,
      "--name",
      fixtureB.name,
      "--task",
      `Runtime smoke ${runtime.run_id} Agent B`,
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  for (const [agent, summary] of [
    [agentA, `Runtime smoke ${runtime.run_id}: Agent A holds ${runtime.resource_id}.`],
    [agentB, `Runtime smoke ${runtime.run_id}: Agent B coordinates for ${runtime.resource_id}.`],
  ]) {
    runCommons(
      executable,
      [
        "plan",
        "publish",
        "--task",
        agent.task_id,
        "--agent",
        agent.agent_id,
        "--summary",
        summary,
        "--json",
      ],
      testEnvironment,
      workspace,
    );
  }
  const lease = runCommons(
    executable,
    [
      "lease",
      "acquire",
      runtime.resource_id,
      "--mode",
      "write",
      "--agent",
      agentA.agent_id,
      "--reason",
      `Runtime smoke ${runtime.run_id}`,
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  const denial = runCommonsWithStatus(
    executable,
    [
      "lease",
      "acquire",
      runtime.resource_id,
      "--mode",
      "exclusive",
      "--agent",
      agentB.agent_id,
      "--reason",
      `Runtime smoke ${runtime.run_id}`,
      "--json",
    ],
    testEnvironment,
    workspace,
    2,
  );
  assert.equal(denial.error_source, "commons-policy");
  runCommons(
    executable,
    [
      "msg",
      "broadcast",
      `Runtime smoke ${runtime.run_id}: Agent A holds ${runtime.resource_id}.`,
      "--sender",
      agentA.agent_id,
      "--task",
      agentA.task_id,
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  runCommons(
    executable,
    [
      "msg",
      "send",
      `@${agentA.agent_id}`,
      `Runtime smoke ${runtime.run_id}: Agent B saw the ${runtime.resource_id} denial.`,
      "--sender",
      agentB.agent_id,
      "--task",
      agentB.task_id,
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  runCommons(
    executable,
    [
      "lease",
      "release",
      lease.lease_id,
      "--agent",
      agentA.agent_id,
      "--fencing-epoch",
      String(lease.fencing_epoch),
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  const complete = runCommons(
    executable,
    ["test", "runtime", "verify", runtime.run_id, "--json"],
    testEnvironment,
    workspace,
  );
  assert.equal(complete.ok, true);
  assert.equal(Object.values(complete.checks).every(Boolean), true);

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      npm: npmVersion,
      package: `${manifest.name}@${manifest.version}`,
      skill_sha256: sha256(packagedSkill),
      targets: installed.installed.map((location) => location.target),
      e2e_scenarios: e2e.results.map((scenario) => scenario.scenario),
    })}\n`,
  );
} finally {
  rmSync(temporaryRoot, {force: true, recursive: true});
}
