#!/usr/bin/env node
import assert from "node:assert/strict";
import {createHash} from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {
  assertTreeOmitsPrivateCredential,
  validatePrivateCredential,
} from "./authenticated-host-support.js";
import {
  assertReleaseCandidateMatchesRepository,
  captureRepositoryEvidence,
  verifyReleaseCandidate,
} from "./evidence-identity.js";
import {
  assertInstalledBins,
  type PackageInstallationContext,
  installAdopterIntegrations,
  installationEvidence,
  installedPackagePath,
  prepareFreshInstallation,
  runNpm,
  uninstallAdopterIntegrations,
  uninstallPackageAndVerifyBins,
  verifyOfflineDoctor,
} from "./runtime-recovery-package-installation.js";
import {
  isolatedEnvironment,
  minimalPath,
  run,
  runRecovery,
} from "./runtime-recovery-process-runner.js";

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
const neutralWorkspace = join(temporaryRoot, "neutral-workspace");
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

const installationContext: PackageInstallationContext = {
  home: npmHome,
  npmCache,
  npmEntrypoint,
  npmGlobalConfig,
  npmUserConfig,
  packageRoot,
  prefix,
  neutralWorkspace,
};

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
  prepareFreshInstallation(installationContext);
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
    const packed = JSON.parse(runNpm(installationContext, [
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
  const sha256 = createHash("sha256").update(readFileSync(tarball)).digest("hex");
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
  runNpm(installationContext, [
    "install",
    "--global",
    "--prefix",
    prefix,
    "--no-audit",
    "--no-fund",
    tarball,
  ], temporaryRoot);

  const installed = installedPackagePath(installationContext);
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
  assertInstalledBins(installationContext);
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
  installAdopterIntegrations(installationContext, cliEntrypoint, recoveryEnvironment);
  verifyOfflineDoctor(installationContext, cliEntrypoint, recoveryEnvironment);
  const matrix = JSON.parse(await runRecovery(process.execPath, [runner], {
    cwd: temporaryRoot,
    environment: recoveryEnvironment,
    recoveryReadyFile,
    timeout: recoveryTimeout,
  })) as JsonObject;
  assert.equal(matrix["ok"], true);
  assert.equal(matrix["package_version"], manifest["version"]);
  const adopterWorkflow = JSON.parse(await runRecovery(process.execPath, [adopterWorkflowRunner], {
    cwd: temporaryRoot,
    environment: recoveryEnvironment,
    recoveryReadyFile,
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
        recoveryReadyFile,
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
  uninstallAdopterIntegrations(installationContext, cliEntrypoint, recoveryEnvironment);
  uninstallPackageAndVerifyBins(installationContext);
  succeeded = true;
  process.stdout.write(`${JSON.stringify({
    ok: true,
    exact_tarball: true,
    retained_release_candidate: retainedReleaseCandidate !== undefined,
    package: `${String(manifest["name"])}@${String(manifest["version"])}`,
    tarball_sha256: sha256,
    npm: "11.19.0",
    installation: installationEvidence(
      `${String(manifest["name"])}@${String(manifest["version"])}`,
      sha256,
    ),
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
