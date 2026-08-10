#!/usr/bin/env node
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {spawn, spawnSync} from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {inspectProcess} from "../process/process-identity.js";
import {
  assertTreeOmitsPrivateCredential,
  drainProcessGroup,
  validatePrivateCredential,
} from "./authenticated-host-support.js";
import {
  assertReleaseCandidateMatchesRepository,
  captureRepositoryEvidence,
  verifyReleaseCandidate,
} from "./evidence-identity.js";

type JsonObject = Record<string, unknown>;

function object(value: unknown, label = "value"): JsonObject {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object`);
  return value as JsonObject;
}

const packageRoot = realpathSync(resolve(fileURLToPath(new URL("../..", import.meta.url))));
const repositoryRoot = realpathSync(resolve(packageRoot, "../.."));
const canonicalTemporaryDirectory = realpathSync(tmpdir());
const temporaryRoot = mkdtempSync(join(tmpdir(), "commons-runtime-recovery-package-"));
const packDirectory = join(temporaryRoot, "pack");
const packInspectionDirectory = join(temporaryRoot, "pack-inspection");
const prefix = join(temporaryRoot, "prefix with spaces & recovery");
const npmHome = join(temporaryRoot, "npm-home");
const npmCache = join(temporaryRoot, "npm-cache");
const npmUserConfig = join(temporaryRoot, "empty-user-npmrc");
const npmGlobalConfig = join(temporaryRoot, "empty-global-npmrc");
const recoveryReadyFile = join(temporaryRoot, "recovery-ready.json");
const authenticatedHostReadyFile = join(temporaryRoot, "authenticated-host-ready.json");
const npmEntrypoint = process.env["npm_execpath"];
const retainedReleaseCandidate = process.env["COMMONS_RELEASE_CANDIDATE_TARBALL"];
const recoveryTimeout = Number(process.env["COMMONS_TEST_RECOVERY_TIMEOUT_MS"] ?? "180000");
const authenticatedCodexTimeout = Number(process.env["COMMONS_TEST_CODEX_TIMEOUT_MS"] ?? "300000");
const requestedModes = process.argv.slice(2);
const runAuthenticatedCodex = requestedModes.includes("--authenticated-codex");
let succeeded = false;
let authenticatedHostProcessGroupDrained = !runAuthenticatedCodex;
let credentialLeakDetected = false;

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
  options: {
    cwd: string;
    environment: NodeJS.ProcessEnv;
    onProcessGroupDrained?: () => void;
    processGroup?: boolean;
    redactFailureOutput?: boolean;
    timeout: number;
  },
): Promise<string> {
  const child = spawn(executable, argv, {
    cwd: options.cwd,
    detached: options.processGroup === true && process.platform !== "win32",
    env: options.environment,
    stdio: ["ignore", "pipe", "pipe"],
  });
  const maximumOutputBytes = 8 * 1_048_576;
  let stdout = "";
  let stderr = "";
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let outputOverflow = false;
  const append = (current: string, chunk: Buffer | string, bytes: number): [string, number] => {
    const value = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    const remaining = maximumOutputBytes - bytes;
    const retained = remaining > 0 ? value.subarray(0, remaining).toString("utf8") : "";
    const nextBytes = bytes + value.length;
    if (nextBytes > maximumOutputBytes) outputOverflow = true;
    return [`${current}${retained}`, nextBytes];
  };
  child.stdout?.on("data", (chunk: Buffer | string) => {
    [stdout, stdoutBytes] = append(stdout, chunk, stdoutBytes);
    if (outputOverflow) signalChild("SIGTERM");
  });
  child.stderr?.on("data", (chunk: Buffer | string) => {
    [stderr, stderrBytes] = append(stderr, chunk, stderrBytes);
    if (outputOverflow) signalChild("SIGTERM");
  });
  const exit = new Promise<{code: number | null; signal: NodeJS.Signals | null}>(
    (resolvePromise, reject) => {
      child.once("error", reject);
      child.once("exit", (code, signal) => resolvePromise({code, signal}));
    },
  );
  const signalChild = (signal: NodeJS.Signals): void => {
    try {
      if (options.processGroup === true && process.platform !== "win32" && child.pid !== undefined) {
        process.kill(-child.pid, signal);
      } else {
        child.kill(signal);
      }
    } catch {
      // The exact child process group exited between observation and signaling.
    }
  };
  let resolveInterruption: ((signal: NodeJS.Signals) => void) | null = null;
  const interruption = new Promise<NodeJS.Signals>((resolvePromise) => {
    resolveInterruption = resolvePromise;
  });
  let interruptionCount = 0;
  const requestInterruption = (signal: NodeJS.Signals): void => {
    interruptionCount += 1;
    if (interruptionCount === 1) resolveInterruption?.(signal);
    else signalChild("SIGKILL");
  };
  const interrupt = (): void => requestInterruption("SIGINT");
  const terminate = (): void => requestInterruption("SIGTERM");
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", terminate);
  const drainChildGroup = async (): Promise<void> => {
    if (options.processGroup === true && child.pid !== undefined) {
      await drainProcessGroup(child.pid);
      options.onProcessGroupDrained?.();
    }
  };
  const cleanupFailedChildren = async (): Promise<void> => {
    const errors: unknown[] = [];
    try {
      await terminateRecordedProcesses();
    } catch (error: unknown) {
      errors.push(error);
    }
    try {
      await drainChildGroup();
    } catch (error: unknown) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, "exact-package child cleanup failed");
  };
  try {
    const first = await Promise.race([
      waitForExit(child, exit, options.timeout).then((result) => ({kind: "exit" as const, result})),
      interruption.then((signal) => ({kind: "interrupted" as const, signal})),
    ]);
    let result = first.kind === "exit" ? first.result : null;
    if (first.kind === "interrupted") {
      signalChild(first.signal);
      result = await waitForExit(child, exit, 40_000);
      if (result === null) {
        signalChild("SIGKILL");
        result = await waitForExit(child, exit, 5_000);
      }
      await cleanupFailedChildren();
      throw new Error(`exact-package runner interrupted by ${first.signal}`);
    }
    if (outputOverflow) {
      signalChild("SIGTERM");
      result = await waitForExit(child, exit, 5_000);
      if (result === null) signalChild("SIGKILL");
      await cleanupFailedChildren();
      throw new Error("exact-package child output exceeded the 8 MiB limit");
    }
    if (result === null) {
      signalChild("SIGTERM");
      result = await waitForExit(child, exit, 40_000);
      if (result === null) {
        signalChild("SIGKILL");
        result = await waitForExit(child, exit, 5_000);
      }
      await cleanupFailedChildren();
      throw new Error(
        options.redactFailureOutput === true
          ? `authenticated host timed out after ${String(options.timeout)}ms`
          : `runtime recovery timed out after ${String(options.timeout)}ms\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    if (result.code !== 0) {
      await cleanupFailedChildren();
    } else {
      await drainChildGroup();
    }
    if (interruptionCount > 0) {
      throw new Error("exact-package runner was interrupted during child cleanup");
    }
    if (result.code !== 0) {
      const diagnostic = stderr.trim().slice(0, 4_096);
      throw new Error(
        options.redactFailureOutput === true
          ? `authenticated host exact-package child failed${diagnostic ? `: ${diagnostic}` : ""}`
          : `${executable} ${argv.join(" ")} failed\nstdout:\n${stdout}\nstderr:\n${stderr}`,
      );
    }
    return stdout;
  } finally {
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
  }
}

function cleanupAuthenticatedHostArtifacts(): void {
  if (!existsSync(authenticatedHostReadyFile)) return;
  if (!authenticatedHostProcessGroupDrained) {
    throw new Error("authenticated host process group cleanup is unconfirmed; recovery pointer retained");
  }
  const ready = JSON.parse(readFileSync(authenticatedHostReadyFile, "utf8")) as JsonObject;
  const candidate = typeof ready["temporary_root"] === "string"
    ? resolve(ready["temporary_root"])
    : null;
  if (
    candidate === null
    || dirname(candidate) !== canonicalTemporaryDirectory
    || !candidate.startsWith(join(canonicalTemporaryDirectory, "commons-auth-codex-"))
  ) {
    throw new Error("authenticated host recovery pointer contains an unsafe temporary root");
  }
  const credential = typeof ready["credential_path"] === "string"
    ? resolve(ready["credential_path"])
    : null;
  const expectedCredential = join(candidate, "home", ".codex", "auth.json");
  if (credential !== expectedCredential) {
    throw new Error("authenticated host recovery pointer contains an unsafe credential path");
  }
  if (existsSync(credential)) {
    const metadata = lstatSync(credential);
    if (!metadata.isFile() || metadata.isSymbolicLink() || metadata.nlink !== 1) {
      throw new Error("authenticated host credential cleanup requires manual recovery; pointer retained");
    }
  }
  rmSync(candidate, {force: true, recursive: true});
  if (existsSync(candidate)) {
    throw new Error("authenticated host temporary root could not be removed; recovery pointer retained");
  }
  rmSync(authenticatedHostReadyFile, {force: true});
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

function withinRoot(root: string, candidate: string): boolean {
  const path = relative(root, resolve(candidate));
  return path === "" || (!path.startsWith(`..${sep}`) && path !== ".." && !isAbsolute(path));
}

try {
  assert.notEqual(process.platform, "win32", "exact-package recovery targets macOS and Linux");
  assert.deepEqual(
    requestedModes.filter((mode) => mode !== "--authenticated-codex"),
    [],
    "unknown exact-package recovery mode",
  );
  assert.ok(
    Number.isSafeInteger(recoveryTimeout) && recoveryTimeout >= 1_000 && recoveryTimeout <= 300_000,
    "COMMONS_TEST_RECOVERY_TIMEOUT_MS must be between 1000 and 300000",
  );
  if (runAuthenticatedCodex) {
    assert.ok(
      Number.isSafeInteger(authenticatedCodexTimeout)
        && authenticatedCodexTimeout >= 30_000
        && authenticatedCodexTimeout <= 600_000,
      "COMMONS_TEST_CODEX_TIMEOUT_MS must be between 30000 and 600000",
    );
    assert.ok(process.env["COMMONS_TEST_CODEX_BIN"], "COMMONS_TEST_CODEX_BIN is required");
    assert.match(
      process.env["COMMONS_TEST_CODEX_SHA256"] ?? "",
      /^[0-9a-f]{64}$/u,
      "COMMONS_TEST_CODEX_SHA256 must pin the trusted Codex executable",
    );
    if (process.platform === "darwin") {
      assert.match(
        process.env["COMMONS_TEST_CODEX_TEAM_ID"] ?? "",
        /^[A-Z0-9]{10}$/u,
        "COMMONS_TEST_CODEX_TEAM_ID must pin the trusted macOS signing team",
      );
    }
    assert.ok(
      process.env["COMMONS_TEST_CODEX_AUTH_FILE"],
      "COMMONS_TEST_CODEX_AUTH_FILE is required",
    );
    const selectedCredential = process.env["COMMONS_TEST_CODEX_AUTH_FILE"];
    assert.ok(selectedCredential);
    assert.equal(
      withinRoot(packageRoot, selectedCredential),
      false,
      "COMMONS_TEST_CODEX_AUTH_FILE must remain outside the npm package root",
    );
    validatePrivateCredential(resolve(selectedCredential));
  }
  mkdirSync(packDirectory, {recursive: true});
  mkdirSync(npmHome, {recursive: true});
  mkdirSync(join(prefix, "lib"), {recursive: true});
  writeFileSync(npmUserConfig, "", {mode: 0o600});
  writeFileSync(npmGlobalConfig, "", {mode: 0o600});
  assert.equal(runNpm(["--version"]).trim(), "11.19.0");
  let manifest: JsonObject;
  let tarball: string;
  if (retainedReleaseCandidate) {
    const verified = verifyReleaseCandidate(resolve(retainedReleaseCandidate));
    assertReleaseCandidateMatchesRepository(
      verified.evidence,
      captureRepositoryEvidence(repositoryRoot),
    );
    const match = /^agent-commons@(.+)$/u.exec(verified.evidence.package);
    assert.ok(match, "retained release candidate package identity is invalid");
    tarball = verified.path;
    manifest = {
      filename: verified.evidence.name,
      name: "agent-commons",
      version: match[1],
    };
  } else {
    const packed = JSON.parse(runNpm([
      "pack",
      "--json",
      "--ignore-scripts",
      "--pack-destination",
      packDirectory,
    ])) as JsonObject[];
    assert.equal(packed.length, 1);
    const packedManifest = packed[0];
    assert.ok(packedManifest);
    manifest = packedManifest;
    tarball = join(packDirectory, String(manifest["filename"]));
  }
  if (runAuthenticatedCodex) {
    const selectedCredential = process.env["COMMONS_TEST_CODEX_AUTH_FILE"];
    assert.ok(selectedCredential);
    mkdirSync(packInspectionDirectory, {mode: 0o700, recursive: true});
    const entries = run("tar", ["-tzf", tarball], {
      cwd: temporaryRoot,
      environment: {...isolatedEnvironment(), PATH: minimalPath()},
    }).trim().split("\n").filter(Boolean);
    assert.ok(entries.length > 0, "exact npm tarball is empty");
    assert.equal(
      entries.every((entry) => entry === "package" || entry.startsWith("package/")),
      true,
      "exact npm tarball contains a path outside package/",
    );
    assert.equal(entries.some((entry) => entry.split("/").includes("..")), false);
    run("tar", ["-xzf", tarball, "-C", packInspectionDirectory], {
      cwd: temporaryRoot,
      environment: {...isolatedEnvironment(), PATH: minimalPath()},
    });
    try {
      assertTreeOmitsPrivateCredential(resolve(selectedCredential), packInspectionDirectory);
    } catch (error: unknown) {
      credentialLeakDetected = true;
      throw error;
    }
  }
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
  const cliEntrypoint = realpathSync(join(installed, "dist", "cli", "commons.js"));
  const installedTestingDirectory = join(installed, "dist", "testing");
  assert.equal(
    existsSync(installedTestingDirectory),
    false,
    "release candidate must omit internal testing runners",
  );
  const runner = join(packageRoot, "dist", "testing", "runtime-recovery-runner.js");
  const adopterWorkflowRunner = join(
    packageRoot,
    "dist",
    "testing",
    "adopter-workflow-runner.js",
  );
  const authenticatedCodexRunner = join(
    packageRoot,
    "dist",
    "testing",
    "authenticated-codex-host-runner.js",
  );
  assert.ok(existsSync(cliEntrypoint), "installed package omitted the Commons CLI entrypoint");
  assert.ok(existsSync(runner), "source checkout omitted the runtime recovery runner");
  assert.ok(existsSync(adopterWorkflowRunner), "source checkout omitted the adopter workflow runner");
  if (runAuthenticatedCodex) {
    assert.ok(
      existsSync(authenticatedCodexRunner),
      "source checkout omitted the authenticated Codex host runner",
    );
  }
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
  const adopterWorkflow = JSON.parse(await runRecovery(process.execPath, [adopterWorkflowRunner], {
    cwd: temporaryRoot,
    environment: recoveryEnvironment,
    timeout: recoveryTimeout,
  })) as JsonObject;
  assert.equal(adopterWorkflow["ok"], true);
  assert.deepEqual(
    object(adopterWorkflow["remote"])["runtimes"],
    ["codex", "claude-code", "cline"],
  );
  let authenticatedCodex: JsonObject | null = null;
  if (runAuthenticatedCodex) {
    const codexExecutable = process.env["COMMONS_TEST_CODEX_BIN"];
    const authFile = process.env["COMMONS_TEST_CODEX_AUTH_FILE"];
    assert.ok(codexExecutable);
    assert.ok(authFile);
    try {
      authenticatedHostProcessGroupDrained = false;
      authenticatedCodex = JSON.parse(await runRecovery(process.execPath, [authenticatedCodexRunner], {
        cwd: temporaryRoot,
        environment: {
          ...recoveryEnvironment,
          COMMONS_TEST_CLI_ENTRYPOINT: cliEntrypoint,
          COMMONS_TEST_CODEX_AUTH_FILE: resolve(authFile),
          COMMONS_TEST_CODEX_BIN: resolve(codexExecutable),
          COMMONS_TEST_CODEX_SHA256: process.env["COMMONS_TEST_CODEX_SHA256"] ?? "",
          ...(process.env["COMMONS_TEST_CODEX_TEAM_ID"]
            ? {COMMONS_TEST_CODEX_TEAM_ID: process.env["COMMONS_TEST_CODEX_TEAM_ID"]}
            : {}),
          COMMONS_TEST_CODEX_TIMEOUT_MS: String(authenticatedCodexTimeout),
          COMMONS_TEST_HOST_EVIDENCE_KIND: "authenticated",
          COMMONS_TEST_HOST_PROCESS_GROUP: "1",
          COMMONS_TEST_HOST_READY_FILE: authenticatedHostReadyFile,
        },
        onProcessGroupDrained: () => {
          authenticatedHostProcessGroupDrained = true;
        },
        processGroup: true,
        redactFailureOutput: true,
        timeout: authenticatedCodexTimeout + 60_000,
      })) as JsonObject;
      assert.equal(authenticatedCodex["ok"], true);
      assert.equal(authenticatedCodex["authenticated"], true);
      assert.equal(authenticatedCodex["evidence_kind"], "authenticated");
      assert.equal(authenticatedCodex["gate"], "authenticated-codex-host");
      assert.equal(existsSync(authenticatedHostReadyFile), false);
    } catch (error: unknown) {
      cleanupAuthenticatedHostArtifacts();
      throw error;
    }
  }
  const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
  succeeded = true;
  process.stdout.write(`${JSON.stringify({
    ok: true,
    exact_tarball: true,
    retained_release_candidate: retainedReleaseCandidate !== undefined,
    package: `${String(manifest["name"])}@${String(manifest["version"])}`,
    tarball_sha256: sha256,
    npm: "11.19.0",
    matrix,
    adopter_workflow: adopterWorkflow,
    ...(authenticatedCodex === null ? {} : {authenticated_codex: authenticatedCodex}),
  })}\n`);
} catch (error: unknown) {
  if (credentialLeakDetected) {
    rmSync(temporaryRoot, {force: true, recursive: true});
    assert.equal(existsSync(temporaryRoot), false, "credential-bearing package artifacts were not removed");
    process.stderr.write("Credential-bearing exact-package artifacts were removed.\n");
  } else {
    process.stderr.write(`Exact-package recovery artifacts retained at ${temporaryRoot}\n`);
  }
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  cleanupAuthenticatedHostArtifacts();
  if (succeeded || credentialLeakDetected) rmSync(temporaryRoot, {force: true, recursive: true});
}
