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

function runText(executable, args, environment, cwd) {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `commons ${args.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return result.stdout;
}

function runHelp(executable, argv, usagePath, tokens, environment, cwd) {
  const result = spawnSync(executable, argv, {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(
    result.status,
    0,
    `commons ${argv.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  assert.match(result.stdout, /^usage: commons /u);
  const normalized = result.stdout.replaceAll(/\s+/gu, " ");
  assert.ok(normalized.includes("[-h]"), `${argv.join(" ")} omitted [-h]`);
  if (usagePath.length > 0) assert.match(normalized, new RegExp(`usage: commons ${usagePath.join(" ")}`));
  for (const token of tokens) assert.ok(result.stdout.includes(token), `${argv.join(" ")} omitted ${token}`);
}

function runUsageError(executable, argv, error, environment, cwd) {
  const result = spawnSync(executable, argv, {
    cwd,
    encoding: "utf8",
    env: environment,
    maxBuffer: 16 * 1024 * 1024,
  });
  assert.equal(result.status, 2, `commons ${argv.join(" ")} unexpectedly exited ${result.status}`);
  assert.equal(result.stdout, "");
  assert.ok(result.stderr.includes(error), `${argv.join(" ")} omitted ${error}`);
}

function runParserFailure(executable, argv, environment, cwd) {
  const result = spawnSync(executable, argv, {
    cwd,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 10_000,
  });
  if (result.error) throw result.error;
  assert.equal(result.status, 2, `commons ${argv.join(" ")} unexpectedly exited ${result.status}`);
  assert.equal(result.stdout, "");
  assert.match(result.stderr, /^usage: commons /u);
  assert.match(result.stderr, /\ncommons(?: [^:]+)?: error: /u);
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

  const rowByPath = new Map(
    installedCommandManifest.rows.map((row) => [row.path.join("\0"), {
      path: [...row.path],
      aliases: [...row.aliases],
      tokens: row.arguments
        .filter((argument) => argument.dest !== "json")
        .map((argument) => argument.flags[0] ?? argument.dest),
    }]),
  );
  for (const extension of installedCommandManifest.extensions) {
    if (extension.kind === "additional_leaf") {
      const source = rowByPath.get(extension.cloneOf.join("\0"));
      assert.ok(source);
      rowByPath.set(extension.path.join("\0"), {
        path: [...extension.path],
        aliases: [],
        tokens: [...source.tokens],
      });
      continue;
    }
    const row = rowByPath.get(extension.path.join("\0"));
    assert.ok(row);
    if (extension.kind === "additional_choices") row.tokens.push(...extension.values);
    if (extension.kind === "additional_arguments") {
      row.tokens.push(...extension.arguments.map((argument) => argument.flags[0] ?? argument.dest));
    }
    if (extension.kind === "additional_flag") row.tokens.push(extension.flag);
  }
  const leafEntries = [...rowByPath.values()].flatMap((row) => [
    {path: row.path, usagePath: row.path, tokens: row.tokens},
    ...row.aliases.map((alias) => ({
      path: [...row.path.slice(0, -1), alias],
      usagePath: row.path,
      tokens: row.tokens,
    })),
  ]);
  assert.equal(leafEntries.length, 97);

  const groups = new Map([["", {path: [], children: []}]]);
  for (const entry of leafEntries) {
    for (let length = 0; length < entry.path.length; length += 1) {
      const path = entry.path.slice(0, length);
      const key = path.join("\0");
      const group = groups.get(key) ?? {path, children: []};
      const child = entry.path[length];
      if (child !== undefined && !group.children.includes(child)) group.children.push(child);
      groups.set(key, group);
    }
  }
  const helpEntries = [
    ...groups.values().map((group) => ({
      path: group.path,
      usagePath: group.path,
      tokens: group.children,
    })),
    ...leafEntries,
  ];
  assert.equal(helpEntries.length, 127);
  for (const entry of helpEntries) {
    for (const argv of [
      [...entry.path, "--help"],
      ["--json", ...entry.path, "--help"],
      [...entry.path, "--help", "--json"],
    ]) {
      runHelp(executable, argv, entry.usagePath, entry.tokens, environment, workspace);
    }
  }
  for (const testCase of [
    {
      argv: ["task", "update", "task_example", "--status", "--help"],
      error: "argument --status: expected one argument",
    },
    {
      argv: ["install-skill", "--target", "invalid", "--help"],
      error: "argument --target: invalid choice: 'invalid'",
    },
    {
      argv: ["daemon", "logs", "--lines", "invalid", "--help"],
      error: "argument --lines: invalid int value: 'invalid'",
    },
    {
      argv: ["status", "--interval", "invalid", "--help"],
      error: "argument --interval: invalid float value: 'invalid'",
    },
    {
      argv: ["task", "update", "task_example", "--summary", "-x", "--help"],
      error: "argument --summary: expected one argument",
    },
    {
      argv: ["status", "--inter", "invalid", "--help"],
      error: "argument --interval: invalid float value: 'invalid'",
    },
    {
      argv: ["task", "update", "task_example", "--summ", "text", "--help"],
      error: "ambiguous option: --summ could match --summary, --summary-file",
    },
    {
      argv: ["status", "--wat=1", "--help"],
      error: "argument --watch: ignored explicit argument '1'",
    },
    {
      argv: ["run", "--re", "path:test", "--help"],
      error: "ambiguous option: --re could match --resource, --reason",
    },
  ]) {
    runUsageError(executable, testCase.argv, testCase.error, environment, workspace);
  }
  runHelp(
    executable,
    ["run", "--res", "path:test", "--help"],
    ["run"],
    ["--resource"],
    environment,
    workspace,
  );
  assert.equal(existsSync(commonsHome), false);

  for (const row of installedCommandManifest.rows) {
    runParserFailure(
      executable,
      [...row.path, "--__commons_contract_invalid__"],
      environment,
      workspace,
    );
    assert.equal(
      existsSync(commonsHome),
      false,
      `commons ${row.path.join(" ")} initialized state before rejecting invalid input`,
    );
  }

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

  assert.equal(
    runText(executable, ["status"], environment, workspace),
    [
      "Commons status",
      "",
      "Agents: 0",
      "",
      "Active leases: 0",
      "",
      "Unread messages: 0",
      "",
      "Recent tasks: 0",
      "",
    ].join("\n"),
  );
  assert.equal(
    runText(executable, ["lease", "conflicts", "path:test"], environment, workspace),
    "No conflicts for path:test (write)\n",
  );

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
