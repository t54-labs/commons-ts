import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {execFileSync, spawnSync} from "node:child_process";
import {
  chmodSync,
  existsSync,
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
import {delimiter, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-skill-tarball-"));
const npmBootstrapPrefix = join(temporaryRoot, "npm-prefix");
const npmCache = join(temporaryRoot, "npm-cache");
const npmHome = join(temporaryRoot, "npm-home");
const npmUserConfig = join(temporaryRoot, "empty-user-npmrc");
const npmGlobalConfig = join(temporaryRoot, "empty-global-npmrc");
const frozenPythonCli = process.env.COMMONS_PYTHON_CLI;
const frozenPythonBin = process.env.COMMONS_PYTHON_BIN;
mkdirSync(join(npmBootstrapPrefix, "lib"), {recursive: true});
mkdirSync(npmHome);
writeFileSync(npmUserConfig, "", {mode: 0o600});
writeFileSync(npmGlobalConfig, "", {mode: 0o600});

function isolatedEnvironment(source = process.env) {
  const allowedNames = new Set([
    "CI",
    "COLORTERM",
    "COMSPEC",
    "FORCE_COLOR",
    "LANG",
    "LC_ALL",
    "LC_CTYPE",
    "NO_COLOR",
    "PATHEXT",
    "SHELL",
    "SYSTEMROOT",
    "SystemRoot",
    "TEMP",
    "TERM",
    "TMP",
    "TMPDIR",
    "TZ",
    "WINDIR",
    "npm_execpath",
  ]);
  return Object.fromEntries(
    Object.entries(source).filter(([key]) => allowedNames.has(key) || key.startsWith("LC_")),
  );
}

function minimalPath(...prefixes) {
  const systemPaths = process.platform === "win32" ? [] : ["/usr/bin", "/bin"];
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
    timeout: 120_000,
  });
}

function sha256(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function installedPackagePath(prefix) {
  return [
    join(prefix, "lib", "node_modules", "agent-commons"),
    join(prefix, "node_modules", "agent-commons"),
  ].find((path) => existsSync(path));
}

function fileTreeSnapshot(root) {
  if (!existsSync(root)) return {};
  const snapshot = {};
  const visit = (directory) => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      const relative = path.slice(root.length + 1);
      snapshot[relative] = {
        mode: statSync(path).mode & 0o777,
        sha256: sha256(path),
      };
    }
  };
  visit(root);
  return snapshot;
}

function fileTreeContains(root, value) {
  if (!existsSync(root)) return false;
  const needle = Buffer.from(value);
  let found = false;
  const visit = (directory) => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      if (found) return;
      const path = join(directory, entry.name);
      if (entry.isDirectory()) visit(path);
      else if (entry.isFile() && readFileSync(path).includes(needle)) found = true;
    }
  };
  visit(root);
  return found;
}

function runCommonsWithStatus(executable, args, environment, cwd, expectedStatus) {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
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

function runInstalledHook(command, input, environment, cwd) {
  const result = spawnSync(
    command,
    [],
    {
      cwd,
      encoding: "utf8",
      env: environment,
      input: JSON.stringify(input),
      killSignal: "SIGKILL",
      maxBuffer: 16 * 1024 * 1024,
      shell: true,
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `native Codex hook failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function runInstalledExecHook(handler, input, environment, cwd) {
  const result = spawnSync(handler.command, handler.args, {
    cwd,
    encoding: "utf8",
    env: environment,
    input: JSON.stringify(input),
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `native Claude Code hook failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function runInstalledClineHook(path, input, environment, cwd) {
  const result = spawnSync(process.execPath, [path], {
    cwd,
    encoding: "utf8",
    env: environment,
    input: typeof input === "string" ? input : JSON.stringify(input),
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    shell: false,
    timeout: 120_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `native Cline hook failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  assert.equal(result.stderr, "");
  return JSON.parse(result.stdout);
}

function runText(executable, args, environment, cwd) {
  const result = spawnSync(executable, args, {
    cwd,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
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
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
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
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30_000,
  });
  if (result.error) throw result.error;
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
  assert.notEqual(process.platform, "win32", "package install lifecycle currently targets macOS and Linux");
  assert.ok(
    frozenPythonCli,
    "COMMONS_PYTHON_CLI must point to the frozen agent-commons 0.4.0 executable",
  );
  assert.ok(
    frozenPythonBin,
    "COMMONS_PYTHON_BIN must point to the frozen agent-commons 0.4.0 interpreter",
  );
  const scrubbedFixture = isolatedEnvironment({
    ...process.env,
    AWS_ACCESS_KEY_ID: "must-not-leak",
    GITHUB_PAT: "must-not-leak",
    HTTPS_PROXY: "https://user:must-not-leak@example.invalid",
    OPENAI_API_KEY: "must-not-leak",
  });
  for (const name of ["AWS_ACCESS_KEY_ID", "GITHUB_PAT", "HTTPS_PROXY", "OPENAI_API_KEY"]) {
    assert.equal(name in scrubbedFixture, false, `${name} escaped environment isolation`);
  }
  runNpm(["run", "build"], packageRoot);
  const packDirectory = join(temporaryRoot, "pack");
  const prefix = join(temporaryRoot, "prefix with spaces & hook");
  const userHome = join(temporaryRoot, "user-home");
  const commonsHome = join(temporaryRoot, "commons-home");
  const workspace = join(temporaryRoot, "workspace");
  const installWorkingDirectory = join(temporaryRoot, "install-cwd");
  mkdirSync(packDirectory);
  mkdirSync(userHome);
  mkdirSync(workspace);
  mkdirSync(installWorkingDirectory);

  const frozenPythonEnvironment = {
    ...isolatedEnvironment(),
    HOME: npmHome,
    PATH: minimalPath(dirname(frozenPythonCli), dirname(frozenPythonBin)),
    USERPROFILE: npmHome,
  };
  assert.deepEqual(
    runCommons(
      frozenPythonCli,
      ["version", "--json"],
      frozenPythonEnvironment,
      installWorkingDirectory,
    ),
    {version: "0.4.0"},
  );
  const frozenDigest = spawnSync(
    frozenPythonBin,
    [
      "-c",
      `from hashlib import sha256
from pathlib import Path
import commons
root = Path(commons.__file__).parent
digest = sha256()
for path in sorted(root.rglob("*.py")):
    digest.update(path.relative_to(root).as_posix().encode())
    digest.update(b"\\0")
    digest.update(path.read_bytes())
    digest.update(b"\\0")
print(digest.hexdigest())`,
    ],
    {
      cwd: installWorkingDirectory,
      encoding: "utf8",
      env: frozenPythonEnvironment,
      killSignal: "SIGKILL",
      maxBuffer: 1024 * 1024,
      timeout: 30_000,
    },
  );
  if (frozenDigest.error) throw frozenDigest.error;
  assert.equal(frozenDigest.status, 0);
  assert.equal(frozenDigest.stderr, "");
  assert.equal(
    frozenDigest.stdout.trim(),
    "528bec3f7a108d8c32677e2b2dacdb8c970ac919b687a0d81758037dc142b9cd",
  );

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
  assert.ok(
    manifest.files.some((file) => file.path === "dist/cli/typescript-command-manifest.json"),
  );
  const tarball = join(packDirectory, manifest.filename);

  runNpm(
    [
      "install",
      "--global",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      tarball,
    ],
    installWorkingDirectory,
  );

  const binDirectory = process.platform === "win32" ? prefix : join(prefix, "bin");
  const executable = join(binDirectory, process.platform === "win32" ? "commons.cmd" : "commons");
  const installedPackage = installedPackagePath(prefix);
  assert.ok(installedPackage, "the isolated global install did not contain agent-commons");
  const installedCommandManifest = JSON.parse(
    readFileSync(join(installedPackage, "dist", "cli", "command-manifest.json"), "utf8"),
  );
  assert.equal(installedCommandManifest.rows.length, 95);
  assert.equal(installedCommandManifest.extensions.length, 11);
  assert.deepEqual(
    installedCommandManifest.extensions.find(
      (extension) =>
        extension.decision === "ADR 0023" && extension.path.join(" ") === "doctor",
    ),
    {
      decision: "ADR 0023",
      dest: "strict",
      flag: "--strict",
      kind: "additional_flag",
      path: ["doctor"],
    },
  );
  const installedTypeScriptCommandManifest = JSON.parse(
    readFileSync(
      join(installedPackage, "dist", "cli", "typescript-command-manifest.json"),
      "utf8",
    ),
  );
  assert.equal(installedTypeScriptCommandManifest.decision, "ADR 0020 and ADR 0026");
  assert.equal(installedTypeScriptCommandManifest.rows.length, 8);

  const environment = isolatedEnvironment();
  environment.HOME = userHome;
  environment.USERPROFILE = userHome;
  environment.COMMONS_HOME = commonsHome;
  environment.CLAUDE_CONFIG_DIR = join(temporaryRoot, "claude config & hooks");
  environment.CLINE_DIR = join(temporaryRoot, "cline config & hooks");
  environment.PATH = minimalPath(binDirectory);

  const rowByPath = new Map(
    [...installedCommandManifest.rows, ...installedTypeScriptCommandManifest.rows].map((row) => [row.path.join("\0"), {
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
  assert.equal(leafEntries.length, 105);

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
  assert.equal(helpEntries.length, 137);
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

  const installedHooks = runCommons(
    executable,
    ["runtime", "install", "--target", "codex", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(installedHooks.configured, true);
  assert.equal(installedHooks.up_to_date, true);
  assert.equal(installedHooks.owned_handler_count, 7);
  assert.equal(installedHooks.path, join(userHome, ".codex", "hooks.json"));
  const installedHooksPayload = JSON.parse(readFileSync(installedHooks.path, "utf8"));
  assert.ok(JSON.stringify(installedHooksPayload).includes(installedPackage));
  const installedHookCommand = (event) => {
    const handlers = installedHooksPayload.hooks[event]
      .flatMap((group) => group.hooks)
      .filter((handler) => handler.command.includes("commons-runtime-codex-v1"));
    assert.equal(handlers.length, 1, `missing packaged ${event} handler`);
    return handlers[0].command;
  };
  assert.deepEqual(
    runCommons(
      executable,
      ["runtime", "status", "--target", "codex", "--scope", "user", "--json"],
      environment,
      workspace,
    ),
    {
      configured: true,
      missing_events: [],
      owned_handler_count: 7,
      path: installedHooks.path,
      scope: "user",
      target: "codex",
      up_to_date: true,
    },
  );
  assert.equal(existsSync(commonsHome), false);

  const installedClaudeHooks = runCommons(
    executable,
    ["runtime", "install", "--target", "claude-code", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(installedClaudeHooks.configured, true);
  assert.equal(installedClaudeHooks.disabled, false);
  assert.equal(installedClaudeHooks.up_to_date, true);
  assert.equal(installedClaudeHooks.owned_handler_count, 11);
  assert.equal(
    installedClaudeHooks.path,
    join(environment.CLAUDE_CONFIG_DIR, "settings.json"),
  );
  const installedClaudePayload = JSON.parse(readFileSync(installedClaudeHooks.path, "utf8"));
  assert.ok(JSON.stringify(installedClaudePayload).includes(installedPackage));
  assert.equal(
    JSON.stringify(installedClaudePayload.hooks.SessionEnd ?? null)
      .includes("commons-runtime-claude-v1"),
    false,
  );
  const installedClaudeHook = (event) => {
    const handlers = installedClaudePayload.hooks[event]
      .flatMap((group) => group.hooks)
      .filter((handler) =>
        Array.isArray(handler.args) && handler.args.includes("commons-runtime-claude-v1"),
      );
    assert.equal(handlers.length, 1, `missing packaged Claude Code ${event} handler`);
    return handlers[0];
  };
  assert.deepEqual(
    runCommons(
      executable,
      ["runtime", "status", "--target", "claude-code", "--scope", "user", "--json"],
      environment,
      workspace,
    ),
    {
      configured: true,
      disabled: false,
      missing_events: [],
      owned_handler_count: 11,
      path: installedClaudeHooks.path,
      scope: "user",
      settings_scope: "user",
      target: "claude-code",
      up_to_date: true,
    },
  );
  assert.equal(existsSync(commonsHome), false);

  const installedClineHooks = runCommons(
    executable,
    ["runtime", "install", "--target", "cline", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(installedClineHooks.configured, true);
  assert.equal(installedClineHooks.up_to_date, true);
  assert.equal(installedClineHooks.owned_handler_count, 5);
  assert.equal(installedClineHooks.path, join(environment.CLINE_DIR, "hooks"));
  assert.equal(installedClineHooks.host_failure_policy, "fail-open");
  assert.deepEqual(installedClineHooks.blocking_events, ["tool_call"]);
  const clineHookPaths = {
    agent_start: join(installedClineHooks.path, "TaskStart.mjs"),
    agent_resume: join(installedClineHooks.path, "TaskResume.mjs"),
    tool_call: join(installedClineHooks.path, "PreToolUse.mjs"),
    tool_result: join(installedClineHooks.path, "PostToolUse.mjs"),
    prompt_submit: join(installedClineHooks.path, "UserPromptSubmit.mjs"),
  };
  for (const path of Object.values(clineHookPaths)) {
    assert.ok(readFileSync(path, "utf8").includes(installedPackage));
  }
  assert.deepEqual(
    runCommons(
      executable,
      ["runtime", "status", "--target", "cline", "--scope", "user", "--json"],
      environment,
      workspace,
    ),
    {
      blocking_events: ["tool_call"],
      configured: true,
      conflicting_paths: [],
      detached_events: [
        "agent_start",
        "agent_resume",
        "tool_result",
        "prompt_submit",
      ],
      host_failure_policy: "fail-open",
      legacy_owned_paths: [],
      missing_events: [],
      omitted_terminal_events: [
        "agent_abort",
        "agent_end",
        "agent_error",
        "session_shutdown",
      ],
      owned_handler_count: 5,
      parsed_only_events: [
        "agent_abort",
        "agent_end",
        "agent_error",
        "pre_compact",
        "session_shutdown",
      ],
      path: installedClineHooks.path,
      scope: "user",
      target: "cline",
      unavailable_file_events: ["pre_compact"],
      up_to_date: true,
    },
  );
  assert.equal(existsSync(commonsHome), false);

  const packagedSkill = join(installedPackage, "skill", "SKILL.md");
  const packagedRule = join(installedPackage, "skill", "cline-rule.md");
  const packagedSkillHash = sha256(packagedSkill);
  const packagedRuleHash = sha256(packagedRule);
  for (const location of installed.installed) {
    assert.equal(sha256(join(location.path, "SKILL.md")), packagedSkillHash);
  }
  const cline = installed.installed.find((location) => location.target === "cline");
  assert.ok(cline?.rule_path);
  assert.equal(sha256(cline.rule_path), packagedRuleHash);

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
  assert.equal(doctor.runtime_adapters.codex.configured, true);
  assert.equal(doctor.runtime_adapters.codex.up_to_date, true);
  assert.equal(doctor.runtime_adapters.claude.configured, true);
  assert.equal(doctor.runtime_adapters.claude.execution_status, "configured_unverified");
  assert.equal(doctor.runtime_adapters.claude.up_to_date, true);
  assert.equal(doctor.runtime_adapters.cline.configured, true);
  assert.equal(doctor.runtime_adapters.cline.execution_status, "configured_unverified");
  assert.equal(doctor.runtime_adapters.cline.up_to_date, true);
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
  runCommons(
    executable,
    ["user", "set", "--name", "Package Tester", "--json"],
    testEnvironment,
    workspace,
  );
  runCommons(
    executable,
    [
      "scope", "enroll", "--workspace", workspace, "--mode", "local", "--scope", "local",
      "--json",
    ],
    testEnvironment,
    workspace,
  );
  const packagedSession = "package_codex_session";
  const packagedStartup = runInstalledHook(installedHookCommand("SessionStart"), {
    session_id: packagedSession,
    transcript_path: null,
    cwd: workspace,
    hook_event_name: "SessionStart",
    source: "startup",
  }, testEnvironment, workspace);
  assert.ok(packagedStartup.hookSpecificOutput.additionalContext.includes("Commons preflight complete"));
  assert.deepEqual(runInstalledHook(installedHookCommand("Stop"), {
    session_id: packagedSession,
    transcript_path: null,
    cwd: workspace,
    hook_event_name: "Stop",
    turn_id: "package_codex_turn",
    stop_hook_active: false,
    last_assistant_message: "must not persist",
  }, testEnvironment, workspace), {});
  assert.ok(
    runCommons(executable, ["agent", "list", "--json"], testEnvironment, workspace)
      .some((agent) => agent.status === "idle" && agent.runtime === "codex"),
  );
  const packagedClaudeSession = "package_claude_session";
  const packagedClaudeStartup = runInstalledExecHook(installedClaudeHook("SessionStart"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "SessionStart",
    source: "startup",
    model: "private-model",
  }, testEnvironment, workspace);
  assert.ok(
    packagedClaudeStartup.hookSpecificOutput.additionalContext
      .includes("Commons preflight complete"),
  );
  for (const agentId of ["package-worker-alpha", "package-worker-beta"]) {
    const started = runInstalledExecHook(installedClaudeHook("SubagentStart"), {
      session_id: packagedClaudeSession,
      transcript_path: "/private/claude-transcript.jsonl",
      cwd: workspace,
      hook_event_name: "SubagentStart",
      agent_id: agentId,
      agent_type: "general-purpose",
    }, testEnvironment, workspace);
    assert.ok(started.hookSpecificOutput.additionalContext.includes("Commons preflight complete"));
  }
  const packagedSubagentPath = join(workspace, "package-claude-subagent.ts");
  const packagedSubagentCall = (agentId, toolUseId) => ({
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "PreToolUse",
    prompt_id: "package_claude_subagent_prompt",
    agent_id: agentId,
    agent_type: "general-purpose",
    tool_name: "Write",
    tool_use_id: toolUseId,
    tool_input: {file_path: packagedSubagentPath, content: "PACKAGE_CLAUDE_PRIVATE_MARKER"},
  });
  const packagedSubagentAlpha = runInstalledExecHook(
    installedClaudeHook("PreToolUse"),
    packagedSubagentCall("package-worker-alpha", "package_subagent_alpha"),
    testEnvironment,
    workspace,
  );
  assert.ok(packagedSubagentAlpha.hookSpecificOutput.additionalContext.includes("epoch 1"));
  const packagedSubagentBetaDenied = runInstalledExecHook(
    installedClaudeHook("PreToolUse"),
    packagedSubagentCall("package-worker-beta", "package_subagent_beta_denied"),
    testEnvironment,
    workspace,
  );
  assert.equal(packagedSubagentBetaDenied.hookSpecificOutput.permissionDecision, "deny");
  assert.ok(
    packagedSubagentBetaDenied.hookSpecificOutput.permissionDecisionReason
      .includes("currently holds a conflicting lease"),
  );
  assert.deepEqual(runInstalledExecHook(installedClaudeHook("SubagentStop"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "SubagentStop",
    agent_id: "package-worker-alpha",
    agent_type: "general-purpose",
    agent_transcript_path: "/private/subagents/package-worker-alpha.jsonl",
    last_assistant_message: "PACKAGE_CLAUDE_PRIVATE_MARKER",
    stop_hook_active: false,
  }, testEnvironment, workspace), {});
  const packagedSubagentBetaGranted = runInstalledExecHook(
    installedClaudeHook("PreToolUse"),
    packagedSubagentCall("package-worker-beta", "package_subagent_beta_granted"),
    testEnvironment,
    workspace,
  );
  assert.ok(packagedSubagentBetaGranted.hookSpecificOutput.additionalContext.includes("epoch 2"));
  assert.deepEqual(runInstalledExecHook(installedClaudeHook("SubagentStop"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "SubagentStop",
    agent_id: "package-worker-beta",
    agent_type: "general-purpose",
    agent_transcript_path: "/private/subagents/package-worker-beta.jsonl",
    last_assistant_message: "PACKAGE_CLAUDE_PRIVATE_MARKER",
    stop_hook_active: false,
  }, testEnvironment, workspace), {});
  const packagedClaudeBefore = runInstalledExecHook(installedClaudeHook("PreToolUse"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "PreToolUse",
    prompt_id: "package_claude_prompt",
    tool_name: "Write",
    tool_use_id: "package_claude_tool",
    tool_input: {
      file_path: join(workspace, "package-claude.ts"),
      content: "PACKAGE_CLAUDE_PRIVATE_MARKER",
    },
  }, testEnvironment, workspace);
  assert.ok(packagedClaudeBefore.hookSpecificOutput.additionalContext.includes("epoch 1"));
  const packagedClaudeDenied = runInstalledExecHook(installedClaudeHook("PreToolUse"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "PreToolUse",
    tool_name: "Write",
  }, testEnvironment, workspace);
  assert.equal(packagedClaudeDenied.hookSpecificOutput.permissionDecision, "deny");
  assert.ok(
    packagedClaudeDenied.hookSpecificOutput.permissionDecisionReason
      .includes("runtime_hook_invalid"),
  );
  assert.deepEqual(runInstalledExecHook(installedClaudeHook("PostToolUse"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "PostToolUse",
    prompt_id: "package_claude_prompt",
    tool_name: "Write",
    tool_use_id: "package_claude_tool",
    tool_input: {file_path: join(workspace, "package-claude.ts")},
    tool_response: {content: "PACKAGE_CLAUDE_PRIVATE_MARKER"},
  }, testEnvironment, workspace), {});
  assert.deepEqual(runInstalledExecHook(installedClaudeHook("Stop"), {
    session_id: packagedClaudeSession,
    transcript_path: "/private/claude-transcript.jsonl",
    cwd: workspace,
    hook_event_name: "Stop",
    prompt_id: "package_claude_prompt",
    last_assistant_message: "PACKAGE_CLAUDE_PRIVATE_MARKER",
  }, testEnvironment, workspace), {});
  assert.ok(
    runCommons(executable, ["agent", "list", "--json"], testEnvironment, workspace)
      .some((agent) => agent.status === "idle" && agent.runtime === "claude-code"),
  );
  assert.equal(fileTreeContains(commonsHome, "PACKAGE_CLAUDE_PRIVATE_MARKER"), false);
  const packagedClineCommon = (hookName, agent = "package-cline-main") => ({
    clineVersion: "3.0.51",
    hookName,
    timestamp: "2026-08-08T02:00:00.000Z",
    taskId: "package-cline-task",
    sessionContext: {rootSessionId: "package-cline-root"},
    workspaceRoots: [workspace],
    userId: "PACKAGE_CLINE_PRIVATE_USER",
    agent_id: agent,
    parent_agent_id: null,
  });
  const packagedClinePath = join(workspace, "package-cline.ts");
  const packagedClineBefore = runInstalledClineHook(clineHookPaths.tool_call, {
    ...packagedClineCommon("tool_call"),
    iteration: 1,
    tool_call: {
      id: "package-cline-call",
      name: "write_to_file",
      input: {path: packagedClinePath, content: "PACKAGE_CLINE_PRIVATE_MARKER"},
    },
  }, testEnvironment, workspace);
  assert.ok(packagedClineBefore.contextModification.includes("epoch 1"));
  const packagedClineDenied = runInstalledClineHook(
    clineHookPaths.tool_call,
    {...packagedClineCommon("prompt_submit"), userPromptSubmit: {prompt: "SECRET"}},
    testEnvironment,
    workspace,
  );
  assert.equal(packagedClineDenied.cancel, true);
  assert.ok(packagedClineDenied.errorMessage.includes("runtime_hook_event_mismatch"));
  assert.equal(fileTreeContains(commonsHome, "PACKAGE_CLINE_PRIVATE_MARKER"), false);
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

  const unrelatedSkillFiles = installed.installed.map((location) => ({
    content: `preserve ${location.target} user file\n`,
    path: join(location.path, `USER-${location.target}.md`),
  }));
  unrelatedSkillFiles.push({
    content: "preserve neighboring Cline rule\n",
    path: join(dirname(cline.rule_path), "user-rule.md"),
  });
  for (const unrelated of unrelatedSkillFiles) {
    writeFileSync(unrelated.path, unrelated.content, "utf8");
  }
  for (const location of installed.installed) {
    writeFileSync(join(location.path, "SKILL.md"), "stale packaged skill\n", "utf8");
  }
  writeFileSync(cline.rule_path, "stale Cline rule\n", "utf8");
  const staleDoctor = runCommons(executable, ["doctor", "--json"], environment, workspace);
  assert.equal(staleDoctor.skills.codex.user_up_to_date, false);
  assert.equal(staleDoctor.skills.claude.user_up_to_date, false);
  assert.equal(staleDoctor.skills.cline.user_up_to_date, false);
  assert.equal(staleDoctor.skills.cline_rule.user_up_to_date, false);
  const refreshed = runCommons(
    executable,
    ["install-skill", "--target", "all", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(refreshed.installed.length, 3);
  for (const location of refreshed.installed) {
    assert.equal(sha256(join(location.path, "SKILL.md")), packagedSkillHash);
  }
  const refreshedCline = refreshed.installed.find((location) => location.target === "cline");
  assert.ok(refreshedCline?.rule_path);
  assert.equal(sha256(refreshedCline.rule_path), packagedRuleHash);
  for (const unrelated of unrelatedSkillFiles) {
    assert.equal(readFileSync(unrelated.path, "utf8"), unrelated.content);
  }
  const refreshedDoctor = runCommons(executable, ["doctor", "--json"], environment, workspace);
  assert.equal(refreshedDoctor.skills.codex.user_up_to_date, true);
  assert.equal(refreshedDoctor.skills.claude.user_up_to_date, true);
  assert.equal(refreshedDoctor.skills.cline.user_up_to_date, true);
  assert.equal(refreshedDoctor.skills.cline_rule.user_up_to_date, true);

  const legacyPackageRoot = join(temporaryRoot, "legacy-npm-package");
  const legacyPackDirectory = join(temporaryRoot, "legacy-pack");
  const legacyBinSource = join(legacyPackageRoot, "bin");
  mkdirSync(legacyPackDirectory);
  mkdirSync(legacyBinSource, {recursive: true});
  writeFileSync(
    join(legacyPackageRoot, "package.json"),
    `${JSON.stringify({
      name: "agent-commons",
      version: "0.4.0",
      type: "module",
      bin: {commons: "bin/commons.js", commonsd: "bin/commonsd.js"},
      files: ["bin", "legacy-only.txt"],
    }, null, 2)}\n`,
    "utf8",
  );
  const legacyProgram = `#!/usr/bin/env node
const command = process.argv[2];
if (command === "version" && process.argv.includes("--json")) {
  process.stdout.write(JSON.stringify({version: "0.4.0"}) + "\\n");
} else {
  process.stderr.write("legacy npm fixture\\n");
  process.exitCode = 2;
}
`;
  for (const name of ["commons.js", "commonsd.js"]) {
    const path = join(legacyBinSource, name);
    writeFileSync(path, legacyProgram, "utf8");
    chmodSync(path, 0o755);
  }
  writeFileSync(join(legacyPackageRoot, "legacy-only.txt"), "old package\n", "utf8");
  const legacyPackResult = JSON.parse(
    runNpm([
      "pack",
      "--json",
      "--ignore-scripts",
      "--pack-destination",
      legacyPackDirectory,
    ], legacyPackageRoot),
  );
  assert.equal(legacyPackResult.length, 1);
  const legacyTarball = join(legacyPackDirectory, legacyPackResult[0].filename);
  const upgradePrefix = join(temporaryRoot, "upgrade-prefix");
  runNpm(
    [
      "install",
      "--global",
      "--prefix",
      upgradePrefix,
      "--no-audit",
      "--no-fund",
      legacyTarball,
    ],
    installWorkingDirectory,
  );
  const upgradeBin = process.platform === "win32" ? upgradePrefix : join(upgradePrefix, "bin");
  const upgradeExecutable = join(
    upgradeBin,
    process.platform === "win32" ? "commons.cmd" : "commons",
  );
  const upgradeEnvironment = {...environment, PATH: minimalPath(upgradeBin)};
  assert.deepEqual(
    runCommons(upgradeExecutable, ["version", "--json"], upgradeEnvironment, workspace),
    {version: "0.4.0"},
  );
  const legacyInstalledPackage = installedPackagePath(upgradePrefix);
  assert.ok(legacyInstalledPackage);
  assert.equal(existsSync(join(legacyInstalledPackage, "legacy-only.txt")), true);
  runNpm(
    [
      "install",
      "--global",
      "--prefix",
      upgradePrefix,
      "--no-audit",
      "--no-fund",
      tarball,
    ],
    installWorkingDirectory,
  );
  assert.deepEqual(
    runCommons(upgradeExecutable, ["version", "--json"], upgradeEnvironment, workspace),
    {version: manifest.version},
  );
  const upgradedPackage = installedPackagePath(upgradePrefix);
  assert.ok(upgradedPackage);
  assert.equal(existsSync(join(upgradedPackage, "legacy-only.txt")), false);
  assert.equal(
    JSON.parse(readFileSync(join(upgradedPackage, "package.json"), "utf8")).version,
    manifest.version,
  );

  const legacyPipxBin = join(
    temporaryRoot,
    "pipx",
    "venvs",
    "agent-commons",
    "bin",
  );
  mkdirSync(legacyPipxBin, {recursive: true});
  const legacyPipxExecutable = join(legacyPipxBin, "commons");
  symlinkSync(frozenPythonCli, legacyPipxExecutable);
  const legacyFirstEnvironment = {
    ...environment,
    PATH: minimalPath(legacyPipxBin, binDirectory),
  };
  assert.deepEqual(
    runCommons("commons", ["version", "--json"], legacyFirstEnvironment, workspace),
    {version: "0.4.0"},
  );
  const shadowedDoctor = runCommons(
    executable,
    ["doctor", "--project-dir", workspace, "--json"],
    legacyFirstEnvironment,
    workspace,
  );
  assert.equal(shadowedDoctor.cli.resolved_path, legacyPipxExecutable);
  assert.equal(shadowedDoctor.cli.shadowed, true);
  assert.equal(shadowedDoctor.cli.migration_required, true);
  assert.deepEqual(shadowedDoctor.cli.legacy_python_paths, [legacyPipxExecutable]);
  assert.ok(
    shadowedDoctor.warnings.some((warning) =>
      warning.includes("legacy Python Commons executable shadows the npm CLI")),
  );
  const npmFirstEnvironment = {
    ...environment,
    PATH: minimalPath(binDirectory, legacyPipxBin),
  };
  assert.deepEqual(
    runCommons("commons", ["version", "--json"], npmFirstEnvironment, workspace),
    {version: manifest.version},
  );
  const unshadowedDoctor = runCommons(
    executable,
    ["doctor", "--project-dir", workspace, "--json"],
    npmFirstEnvironment,
    workspace,
  );
  assert.equal(unshadowedDoctor.cli.resolved_path, executable);
  assert.equal(unshadowedDoctor.cli.shadowed, false);
  assert.equal(unshadowedDoctor.cli.migration_required, false);
  assert.deepEqual(unshadowedDoctor.cli.legacy_python_paths, [legacyPipxExecutable]);
  assert.equal(unshadowedDoctor.cli.path_candidates.length, 2);

  const neutralDirectory = join(temporaryRoot, "neutral-cwd");
  const virtualEnvironmentRoot = join(temporaryRoot, "python-virtualenv");
  const virtualEnvironmentBin = join(virtualEnvironmentRoot, "bin");
  const poisonPythonPath = join(virtualEnvironmentRoot, "site-packages");
  const pythonInvokedMarker = join(virtualEnvironmentRoot, "python-invoked");
  mkdirSync(neutralDirectory);
  mkdirSync(virtualEnvironmentBin, {recursive: true});
  mkdirSync(poisonPythonPath, {recursive: true});
  const poisonProgram = `#!/usr/bin/env node
require("node:fs").writeFileSync(${JSON.stringify(pythonInvokedMarker)}, "invoked\\n");
process.exitCode = 97;
`;
  for (const name of ["python", "python3", "python3.11"]) {
    const poisonPython = join(virtualEnvironmentBin, name);
    writeFileSync(poisonPython, poisonProgram, "utf8");
    chmodSync(poisonPython, 0o755);
  }
  const poisonCommons = join(poisonPythonPath, "commons");
  mkdirSync(poisonCommons);
  writeFileSync(
    join(poisonCommons, "__init__.py"),
    "raise RuntimeError('must not import')\n",
    "utf8",
  );
  const virtualEnvironment = {
    ...environment,
    PATH: minimalPath(virtualEnvironmentBin, binDirectory),
    PYTHONPATH: poisonPythonPath,
    VIRTUAL_ENV: virtualEnvironmentRoot,
  };
  assert.deepEqual(
    runCommons(executable, ["version", "--json"], virtualEnvironment, neutralDirectory),
    {version: manifest.version},
  );
  const virtualDoctor = runCommons(
    executable,
    ["doctor", "--project-dir", neutralDirectory, "--json"],
    virtualEnvironment,
    neutralDirectory,
  );
  assert.equal(virtualDoctor.package.name, "agent-commons");
  assert.equal(virtualDoctor.package.node.supported, true);
  assert.equal(virtualDoctor.package.node.executable, process.execPath);
  assert.equal(existsSync(pythonInvokedMarker), false);
  assert.deepEqual(
    readFileSync(join(poisonCommons, "__init__.py"), "utf8"),
    "raise RuntimeError('must not import')\n",
  );
  assert.deepEqual(readdirSync(neutralDirectory), []);

  mkdirSync(commonsHome, {recursive: true});
  const retainedState = join(commonsHome, "uninstall-preserves-user-state");
  writeFileSync(retainedState, "retain\n", "utf8");
  runCommons(
    executable,
    [
      "remote",
      "add",
      "retained",
      "--url",
      "http://127.0.0.1:9",
      "--token-env",
      "RETAINED_RELAY_TOKEN",
      "--project",
      "retained",
      "--json",
    ],
    environment,
    workspace,
  );
  assert.equal(existsSync(join(commonsHome, "remotes.json")), true);
  assert.equal(existsSync(join(commonsHome, "state", "commons.db")), true);
  const uninstalledHooks = runCommons(
    executable,
    ["runtime", "uninstall", "--target", "codex", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(uninstalledHooks.removed_handler_count, 7);
  assert.equal(uninstalledHooks.configured, false);
  assert.equal(readFileSync(installedHooks.path, "utf8").includes("commons-runtime-codex-v1"), false);
  const uninstalledClaudeHooks = runCommons(
    executable,
    ["runtime", "uninstall", "--target", "claude-code", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(uninstalledClaudeHooks.removed_handler_count, 11);
  assert.equal(uninstalledClaudeHooks.configured, false);
  assert.equal(
    readFileSync(installedClaudeHooks.path, "utf8").includes("commons-runtime-claude-v1"),
    false,
  );
  const uninstalledClineHooks = runCommons(
    executable,
    ["runtime", "uninstall", "--target", "cline", "--scope", "user", "--json"],
    environment,
    workspace,
  );
  assert.equal(uninstalledClineHooks.removed_handler_count, 5);
  assert.equal(uninstalledClineHooks.configured, false);
  for (const path of Object.values(clineHookPaths)) assert.equal(existsSync(path), false);
  const commonsStateBeforeUninstall = fileTreeSnapshot(commonsHome);
  const userSkillsBeforeUninstall = fileTreeSnapshot(userHome);
  runNpm(
    [
      "uninstall",
      "--global",
      "--prefix",
      prefix,
      "--no-audit",
      "--no-fund",
      "agent-commons",
    ],
    installWorkingDirectory,
  );
  assert.equal(installedPackagePath(prefix), undefined);
  assert.equal(existsSync(executable), false);
  assert.equal(
    existsSync(join(binDirectory, process.platform === "win32" ? "commonsd.cmd" : "commonsd")),
    false,
  );
  assert.equal(readFileSync(retainedState, "utf8"), "retain\n");
  assert.deepEqual(fileTreeSnapshot(commonsHome), commonsStateBeforeUninstall);
  assert.deepEqual(fileTreeSnapshot(userHome), userSkillsBeforeUninstall);
  assert.deepEqual(readdirSync(installWorkingDirectory), []);

  process.stdout.write(
    `${JSON.stringify({
      ok: true,
      npm: npmVersion,
      package: `${manifest.name}@${manifest.version}`,
      skill_sha256: packagedSkillHash,
      targets: installed.installed.map((location) => location.target),
      e2e_scenarios: e2e.results.map((scenario) => scenario.scenario),
      npm_upgrade_from: "agent-commons@0.4.0",
      python_path_coexistence: "agent-commons==0.4.0",
      path_shadow_detected: true,
      neutral_cwd_install: true,
      skills_refreshed: true,
      codex_hooks_exercised: true,
      codex_hooks_uninstalled: true,
      claude_hooks_exercised: true,
      claude_hooks_uninstalled: true,
      cline_hooks_exercised: true,
      cline_hooks_uninstalled: true,
      virtualenv_isolated: true,
      uninstall_preserved_user_state: true,
    })}\n`,
  );
} finally {
  rmSync(temporaryRoot, {force: true, recursive: true});
}
