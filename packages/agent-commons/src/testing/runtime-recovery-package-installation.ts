import assert from "node:assert/strict";
import {existsSync, mkdirSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
import {
  isolatedEnvironment,
  minimalPath,
  run,
} from "./runtime-recovery-process-runner.js";

type JsonObject = Record<string, unknown>;
type PackageBin = "commons" | "commonsd";

const bins = ["commons", "commonsd"] as const;
const runtimes = ["codex", "claude-code", "cline"] as const;

export interface PackageInstallationContext {
  home: string;
  npmCache: string;
  npmEntrypoint: string | undefined;
  npmGlobalConfig: string;
  npmUserConfig: string;
  packageRoot: string;
  prefix: string;
  neutralWorkspace: string;
}

function object(value: unknown, label: string): JsonObject {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as JsonObject;
}

export function npmEnvironment(context: PackageInstallationContext): NodeJS.ProcessEnv {
  return {
    ...isolatedEnvironment(),
    HOME: context.home,
    USERPROFILE: context.home,
    PATH: minimalPath(),
    npm_config_cache: context.npmCache,
    npm_config_globalconfig: context.npmGlobalConfig,
    npm_config_prefix: context.prefix,
    npm_config_userconfig: context.npmUserConfig,
  };
}

export function runNpm(
  context: PackageInstallationContext,
  argv: readonly string[],
  cwd = context.packageRoot,
): string {
  assert.ok(context.npmEntrypoint, "npm_execpath is required for the exact-package recovery gate");
  const npxEntrypoint = join(dirname(context.npmEntrypoint), "npx-cli.js");
  assert.ok(existsSync(npxEntrypoint), "npm installation omitted npx-cli.js");
  return run(process.execPath, [npxEntrypoint, "-y", "npm@11.19.0", ...argv], {
    cwd,
    environment: npmEnvironment(context),
  });
}

export function prepareFreshInstallation(context: PackageInstallationContext): void {
  assert.equal(existsSync(context.home), false, "exact-package HOME must start fresh");
  assert.equal(
    existsSync(context.neutralWorkspace),
    false,
    "neutral workspace must start fresh",
  );
  mkdirSync(context.home, {recursive: true});
  mkdirSync(context.neutralWorkspace, {recursive: true});
  mkdirSync(join(context.prefix, "lib"), {recursive: true});
  writeFileSync(context.npmUserConfig, "", {mode: 0o600});
  writeFileSync(context.npmGlobalConfig, "", {mode: 0o600});
  assert.equal(runNpm(context, ["--version"]).trim(), "11.19.0");
}

export function installedPackagePath(context: PackageInstallationContext): string {
  const path = [
    join(context.prefix, "lib", "node_modules", "agent-commons"),
    join(context.prefix, "node_modules", "agent-commons"),
  ].find(existsSync);
  assert.ok(path, "the exact-package recovery prefix omitted agent-commons");
  return path;
}

function installedBinPath(context: PackageInstallationContext, name: PackageBin): string {
  return join(context.prefix, "bin", name);
}

export function assertInstalledBins(context: PackageInstallationContext): void {
  for (const name of bins) {
    assert.ok(existsSync(installedBinPath(context, name)), `installed package omitted the ${name} bin`);
  }
}

function runInstalledCli(
  context: PackageInstallationContext,
  cliEntrypoint: string,
  argv: readonly string[],
  environment: NodeJS.ProcessEnv,
): JsonObject {
  return object(
    JSON.parse(run(process.execPath, [cliEntrypoint, ...argv, "--json"], {
      cwd: context.neutralWorkspace,
      environment,
    })) as unknown,
    `commons ${argv.join(" ")} report`,
  );
}

export function installAdopterIntegrations(
  context: PackageInstallationContext,
  cliEntrypoint: string,
  environment: NodeJS.ProcessEnv,
): void {
  const skills = runInstalledCli(
    context,
    cliEntrypoint,
    ["install-skill", "--target", "all", "--scope", "user"],
    environment,
  );
  assert.equal(skills["ok"], true, "exact-package Skill installation failed");
  for (const skill of [
    join(context.home, ".agents", "skills", "commons", "SKILL.md"),
    join(context.home, ".claude", "skills", "commons", "SKILL.md"),
    join(context.home, ".cline", "skills", "commons", "SKILL.md"),
  ]) {
    assert.ok(existsSync(skill), `exact-package Skill installation omitted ${skill}`);
  }
  for (const target of runtimes) {
    const runtime = runInstalledCli(
      context,
      cliEntrypoint,
      ["runtime", "install", "--target", target, "--scope", "user"],
      environment,
    );
    assert.equal(runtime["ok"], true, `${target} runtime adapter installation failed`);
    assert.equal(runtime["configured"], true, `${target} runtime adapter was not configured`);
    assert.equal(runtime["up_to_date"], true, `${target} runtime adapter was not current`);
  }
}

export function verifyOfflineDoctor(
  context: PackageInstallationContext,
  cliEntrypoint: string,
  environment: NodeJS.ProcessEnv,
): void {
  const scope = runInstalledCli(
    context,
    cliEntrypoint,
    ["scope", "enroll", "--workspace", context.neutralWorkspace, "--mode", "disabled"],
    environment,
  );
  assert.equal(scope["mode"], "disabled");
  const doctor = runInstalledCli(
    context,
    cliEntrypoint,
    ["doctor", "--fix", "--project-dir", context.neutralWorkspace],
    environment,
  );
  assert.equal(doctor["ok"], true, "exact-package Doctor failed");
  assert.equal(
    object(doctor["connectivity"], "Doctor connectivity")["attempted"],
    false,
    "disabled-scope Doctor attempted network connectivity",
  );
}

export function uninstallAdopterIntegrations(
  context: PackageInstallationContext,
  cliEntrypoint: string,
  environment: NodeJS.ProcessEnv,
): void {
  for (const target of runtimes) {
    const runtime = runInstalledCli(
      context,
      cliEntrypoint,
      ["runtime", "uninstall", "--target", target, "--scope", "user"],
      environment,
    );
    assert.equal(runtime["ok"], true, `${target} runtime adapter uninstall failed`);
    assert.equal(runtime["configured"], false, `${target} runtime adapter remained configured`);
  }
}

export function uninstallPackageAndVerifyBins(context: PackageInstallationContext): void {
  runNpm(context, [
    "uninstall",
    "--global",
    "--prefix",
    context.prefix,
    "--no-audit",
    "--no-fund",
    "agent-commons",
  ], context.neutralWorkspace);
  for (const name of bins) {
    assert.equal(
      existsSync(installedBinPath(context, name)),
      false,
      `npm uninstall left the ${name} bin installed`,
    );
  }
}

export function installationEvidence(packageName: string, tarballSha256: string): JsonObject {
  return {
    fresh_home: true,
    neutral_workspace: true,
    package: packageName,
    tarball_sha256: tarballSha256,
    bins: [...bins],
    skills: [...runtimes],
    runtime_adapters: [...runtimes],
    doctor: {ok: true, connectivity_attempted: false},
    runtime_adapters_uninstalled: [...runtimes],
    npm_uninstall: true,
    bins_removed: [...bins],
  };
}
