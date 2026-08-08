#!/usr/bin/env node
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawn, spawnSync} from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {inspectProcess} from "../process/process-identity.js";

type JsonObject = Record<string, unknown>;

const packageRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-runtime-recovery-package-"));
const packDirectory = join(temporaryRoot, "pack");
const prefix = join(temporaryRoot, "prefix with spaces & recovery");
const npmHome = join(temporaryRoot, "npm-home");
const npmCache = join(temporaryRoot, "npm-cache");
const npmUserConfig = join(temporaryRoot, "empty-user-npmrc");
const npmGlobalConfig = join(temporaryRoot, "empty-global-npmrc");
const recoveryReadyFile = join(temporaryRoot, "recovery-ready.json");
const npmEntrypoint = process.env["npm_execpath"];
const recoveryTimeout = Number(process.env["COMMONS_TEST_RECOVERY_TIMEOUT_MS"] ?? "180000");
let succeeded = false;

function isolatedEnvironment(): NodeJS.ProcessEnv {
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
  return Object.fromEntries(
    Object.entries(process.env).filter(([key]) => allowed.has(key) || key.startsWith("LC_")),
  );
}

function minimalPath(...prefixes: string[]): string {
  return [...prefixes, dirname(process.execPath), "/usr/bin", "/bin"]
    .filter(Boolean)
    .join(":");
}

function run(
  executable: string,
  argv: readonly string[],
  options: {cwd: string; environment: NodeJS.ProcessEnv; timeout?: number},
): string {
  const result = spawnSync(executable, argv, {
    cwd: options.cwd,
    encoding: "utf8",
    env: options.environment,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    timeout: options.timeout ?? 180_000,
  });
  if (result.error) throw result.error;
  assert.equal(
    result.status,
    0,
    `${executable} ${argv.join(" ")} failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
  );
  return result.stdout;
}

interface ReadyProcess {
  pid: number | null;
  identity: string | null;
}

interface RecoveryReady {
  relay_pid: number | null;
  relay_identity: string | null;
  daemons: ReadyProcess[];
}

function sameProcess(pid: number | null, identity: string | null): boolean {
  return pid !== null && identity !== null && inspectProcess(pid).token === identity;
}

async function waitForExit(
  child: ReturnType<typeof spawn>,
  exit: Promise<{code: number | null; signal: NodeJS.Signals | null}>,
  timeoutMilliseconds: number,
): Promise<{code: number | null; signal: NodeJS.Signals | null} | null> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return {code: child.exitCode, signal: child.signalCode};
  }
  return new Promise((resolvePromise, reject) => {
    const timeout = setTimeout(() => resolvePromise(null), timeoutMilliseconds);
    void exit.then((result) => {
      clearTimeout(timeout);
      resolvePromise(result);
    }, (error: unknown) => {
      clearTimeout(timeout);
      reject(error);
    });
  });
}

async function terminateRecordedProcesses(): Promise<void> {
  if (!existsSync(recoveryReadyFile)) return;
  let ready: RecoveryReady;
  try {
    ready = JSON.parse(readFileSync(recoveryReadyFile, "utf8")) as RecoveryReady;
  } catch {
    return;
  }
  const processes: ReadyProcess[] = [
    {pid: ready.relay_pid, identity: ready.relay_identity},
    ...(Array.isArray(ready.daemons) ? ready.daemons : []),
  ];
  for (const candidate of processes) {
    if (!sameProcess(candidate.pid, candidate.identity)) continue;
    try {
      process.kill(candidate.pid ?? 0, "SIGCONT");
      process.kill(candidate.pid ?? 0, "SIGKILL");
    } catch {
      // The exact recorded process exited between identity validation and signaling.
    }
  }
  const deadline = Date.now() + 5_000;
  while (
    Date.now() < deadline
    && processes.some((candidate) => sameProcess(candidate.pid, candidate.identity))
  ) {
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 50));
  }
  assert.equal(
    processes.some((candidate) => sameProcess(candidate.pid, candidate.identity)),
    false,
    "recorded runtime recovery processes did not exit",
  );
}

async function runRecovery(
  executable: string,
  argv: readonly string[],
  options: {cwd: string; environment: NodeJS.ProcessEnv; timeout: number},
): Promise<string> {
  const child = spawn(executable, argv, {
    cwd: options.cwd,
    env: options.environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer | string) => {
    stdout += String(chunk);
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    stderr += String(chunk);
  });
  const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
    (resolvePromise, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolvePromise({code, signal}));
    },
  );
  let result = await waitForExit(child, exit, options.timeout);
  if (result === null) {
    child.kill("SIGTERM");
    result = await waitForExit(child, exit, 40_000);
    if (result === null) {
      child.kill("SIGKILL");
      result = await waitForExit(child, exit, 5_000);
    }
    await terminateRecordedProcesses();
    throw new Error(
      `runtime recovery timed out after ${String(options.timeout)}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    );
  }
  if (result.code !== 0) await terminateRecordedProcesses();
  assert.equal(
    result.code,
    0,
    `${executable} ${argv.join(" ")} failed\nstdout:\n${stdout}\nstderr:\n${stderr}`,
  );
  return stdout;
}

function npmEnvironment(): NodeJS.ProcessEnv {
  return {
    ...isolatedEnvironment(),
    HOME: npmHome,
    USERPROFILE: npmHome,
    PATH: minimalPath(),
    npm_config_cache: npmCache,
    npm_config_globalconfig: npmGlobalConfig,
    npm_config_prefix: prefix,
    npm_config_userconfig: npmUserConfig,
  };
}

function runNpm(argv: readonly string[], cwd = packageRoot): string {
  assert.ok(npmEntrypoint, "npm_execpath is required for the exact-package recovery gate");
  const npxEntrypoint = join(dirname(npmEntrypoint), "npx-cli.js");
  assert.ok(existsSync(npxEntrypoint), "npm installation omitted npx-cli.js");
  return run(process.execPath, [npxEntrypoint, "-y", "npm@11.19.0", ...argv], {
    cwd,
    environment: npmEnvironment(),
  });
}

function installedPackagePath(): string {
  const path = [
    join(prefix, "lib", "node_modules", "agent-commons"),
    join(prefix, "node_modules", "agent-commons"),
  ].find(existsSync);
  assert.ok(path, "the exact-package recovery prefix omitted agent-commons");
  return path;
}

try {
  assert.notEqual(process.platform, "win32", "exact-package recovery targets macOS and Linux");
  assert.ok(
    Number.isSafeInteger(recoveryTimeout) && recoveryTimeout >= 1_000 && recoveryTimeout <= 300_000,
    "COMMONS_TEST_RECOVERY_TIMEOUT_MS must be between 1000 and 300000",
  );
  mkdirSync(packDirectory, {recursive: true});
  mkdirSync(npmHome, {recursive: true});
  mkdirSync(join(prefix, "lib"), {recursive: true});
  writeFileSync(npmUserConfig, "", {mode: 0o600});
  writeFileSync(npmGlobalConfig, "", {mode: 0o600});
  assert.equal(runNpm(["--version"]).trim(), "11.19.0");
  const packed = JSON.parse(runNpm([
    "pack",
    "--json",
    "--ignore-scripts",
    "--pack-destination",
    packDirectory,
  ])) as JsonObject[];
  assert.equal(packed.length, 1);
  const manifest = packed[0];
  assert.ok(manifest);
  const filename = String(manifest["filename"]);
  const tarball = join(packDirectory, filename);
  runNpm([
    "install",
    "--global",
    "--prefix",
    prefix,
    "--no-audit",
    "--no-fund",
    tarball,
  ], temporaryRoot);

  const installed = installedPackagePath();
  const cliEntrypoint = join(installed, "dist", "cli", "commons.js");
  const runner = join(installed, "dist", "testing", "runtime-recovery-runner.js");
  assert.ok(existsSync(cliEntrypoint), "installed package omitted the Commons CLI entrypoint");
  assert.ok(existsSync(runner), "installed package omitted the runtime recovery runner");
  const recoveryEnvironment: NodeJS.ProcessEnv = {
    ...isolatedEnvironment(),
    HOME: npmHome,
    USERPROFILE: npmHome,
    PATH: minimalPath(join(prefix, "bin")),
    COMMONS_TEST_CLI_ENTRYPOINT: cliEntrypoint,
    COMMONS_TEST_PLATFORM_LABEL: `exact-package-${process.platform}`,
    COMMONS_TEST_READY_FILE: recoveryReadyFile,
    ...(process.env["COMMONS_TEST_HOLD_AFTER_SETUP"] === "1"
      ? {COMMONS_TEST_HOLD_AFTER_SETUP: "1"}
      : {}),
  };
  const matrix = JSON.parse(await runRecovery(process.execPath, [runner], {
    cwd: temporaryRoot,
    environment: recoveryEnvironment,
    timeout: recoveryTimeout,
  })) as JsonObject;
  assert.equal(matrix["ok"], true);
  assert.equal(matrix["package_version"], manifest["version"]);
  const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  succeeded = true;
  process.stdout.write(`${JSON.stringify({
    ok: true,
    exact_tarball: true,
    package: `${String(manifest["name"])}@${String(manifest["version"])}`,
    tarball_sha256: sha256,
    npm: "11.19.0",
    matrix,
  })}\n`);
} catch (error: unknown) {
  process.stderr.write(`Exact-package recovery artifacts retained at ${temporaryRoot}\n`);
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  if (succeeded) rmSync(temporaryRoot, {force: true, recursive: true});
}
