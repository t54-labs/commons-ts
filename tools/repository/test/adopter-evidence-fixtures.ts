import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import type {AdopterEvidenceInputs} from "../src/create-adopter-evidence.ts";
import {createReleaseSbom} from "../src/create-release-sbom.ts";

export type JsonObject = Record<string, unknown>;

const directories: string[] = [];
export const images = {
  arm64: "node:24.14.0-bookworm-slim@sha256:b3e8b37cd3102ef30c77d039f15baffe72c18fa23058c6e18b75a2e2faaad2e3",
  x64: "node:24.14.0-bookworm-slim@sha256:4bd6219054c8bebcd26a66bfd8ca0bd6e1024b4b97474c59bb7ee3bbcbef4fe8",
} as const;
export const runtimeRecoveryScenarios = [
  "threaded-direct-message-handoff",
  "daemon-suspend-resume",
  "daemon-sigkill-restart",
  "relay-sigkill-restart",
  "stale-cursor-replay-deduplication",
  "durable-next-turn-attention",
  "lease-conflict",
  "lease-renewal",
  "fenced-release",
  "post-release-takeover",
] as const;
export const runtimeRecoverySqliteFiles = [
  "relay-home/relay/relay.db",
  "codex-commons-home/state/remote-subscriptions.db",
  "codex-commons-home/state/runtime-hooks.db",
  "codex-commons-home/state/runtime-wakes.db",
  "claude-code-commons-home/state/remote-subscriptions.db",
  "claude-code-commons-home/state/runtime-hooks.db",
  "claude-code-commons-home/state/runtime-wakes.db",
  "cline-commons-home/state/remote-subscriptions.db",
  "cline-commons-home/state/runtime-hooks.db",
  "cline-commons-home/state/runtime-wakes.db",
] as const;
const compatibilityGates = [
  {
    id: "frozen-cli-process-matrix",
    command: "npm run test:gate:m7",
    coverage: "95 command leaves and four Python/TypeScript client/Relay pairings",
  },
  {
    id: "python-test-parity",
    command: "npm run check:parity",
    coverage: "every frozen Python core and release test mapped to executable TypeScript evidence",
  },
  {
    id: "sqlite-and-protocol-hardening",
    command: "npm run test:gate:m10:migrations && npm run test:gate:m10:durability && npm run test:gate:m10:leases",
    coverage: "migration faults, generation backups, inbox/SSE durability, and fenced lease linearizability",
  },
  {
    id: "exact-artifact-runtime",
    command: "npm run test:gate:m8",
    coverage: "exact npm tarball, Codex, Claude Code, Cline, daemon/Relay restart, and cursor recovery",
  },
] as const;

export function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function writeJson(path: string, value: unknown): void {
  writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
}

function git(root: string, ...arguments_: string[]): string {
  return execFileSync("git", arguments_, {cwd: root, encoding: "utf8"}).trim();
}

export function validLinuxReport(
  architecture: "arm64" | "x64" = "arm64",
  identity = {digest: "d".repeat(64), package: "agent-commons@0.5.0-alpha.3"},
): JsonObject {
  return {
    ok: true,
    platform: "linux",
    architecture,
    node: "v24.14.0",
    npm: "11.19.0",
    package: identity.package,
    tarball_sha256: identity.digest,
    image: images[architecture],
    source_checkout_mounted: false,
    doctor_ok: true,
    skills: ["codex", "claude-code", "cline"],
    runtime_adapters: ["codex", "claude-code", "cline"],
    collaboration: {
      acknowledgements: 1,
      agents: 3,
      broadcasts: 1,
      direct_messages: 1,
      fencing_takeovers: 1,
      lease_conflicts: 1,
      lease_renewals: 1,
      runtimes: ["codex", "claude-code", "cline"],
      tasks_completed: 1,
    },
    scopes: {
      disabled: true,
      local: true,
      local_agents: 1,
      network_canary_connections: 0,
    },
    uninstall_ok: true,
  };
}

export function validUpgradeReport(
  current = {digest: "c".repeat(64), package: "agent-commons@0.5.0-alpha.3"},
  baseline = {digest: "b".repeat(64), package: "agent-commons@0.5.0-alpha.2"},
): JsonObject {
  return {
    ok: true,
    baseline: baseline.package,
    baseline_sha256: baseline.digest,
    current: current.package,
    current_sha256: current.digest,
    backup_generations: 3,
    persisted_tasks: 2,
    persisted_active_leases: 1,
    skill_refreshes: 3,
    runtime_adapter_refreshes: 9,
    sqlite_integrity: "ok",
    audit_integrity: "ok",
    elapsed_ms: 25,
  };
}

export function validSelfHostingReport(
  kitManifestSha256: string,
  identity = {digest: "c".repeat(64), package: "agent-commons@0.5.0-alpha.3"},
  sourceCommit = "d".repeat(40),
): JsonObject {
  return {
    ok: true,
    package: identity.package,
    package_sha256: identity.digest,
    source_commit: sourceCommit,
    relay_image_id: `sha256:${"a".repeat(64)}`,
    console_image_id: `sha256:${"b".repeat(64)}`,
    non_root: true,
    relay_private: true,
    tls_proxy: true,
    secure_console_cookie_session: true,
    tls_console_sse_activity: true,
    tls_console_sse_message: true,
    relay_crash_restart_count: 1,
    graceful_shutdown: true,
    backup_restore: true,
    pre_backup_state_restored: true,
    post_backup_state_removed: true,
    node: "v24.14.0",
    npm: "11.19.0",
    compose: "5.4.0",
    kit_manifest_sha256: kitManifestSha256,
    elapsed_seconds: 23,
  };
}

function collaborationEvidence(): JsonObject {
  return {
    acknowledgements: 1,
    agents: 3,
    broadcasts: 1,
    direct_messages: 1,
    fencing_takeovers: 1,
    lease_conflicts: 1,
    lease_renewals: 1,
    runtimes: ["codex", "claude-code", "cline"],
    tasks_completed: 1,
  };
}

function scopeEvidence(): JsonObject {
  return {
    disabled: true,
    local: true,
    local_agents: 1,
    network_canary_connections: 0,
  };
}

export function validMacosReport(
  identity = {digest: "d".repeat(64), package: "agent-commons@0.5.0-alpha.3"},
): JsonObject {
  const version = identity.package.slice("agent-commons@".length);
  return {
    ok: true,
    exact_tarball: true,
    retained_release_candidate: true,
    package: identity.package,
    tarball_sha256: identity.digest,
    npm: "11.19.0",
    installation: {
      fresh_home: true,
      neutral_workspace: true,
      package: identity.package,
      tarball_sha256: identity.digest,
      bins: ["commons", "commonsd"],
      skills: ["codex", "claude-code", "cline"],
      runtime_adapters: ["codex", "claude-code", "cline"],
      doctor: {ok: true, connectivity_attempted: false},
      runtime_adapters_uninstalled: ["codex", "claude-code", "cline"],
      npm_uninstall: true,
      bins_removed: ["commons", "commonsd"],
    },
    matrix: {
      ok: true,
      platform: "exact-package-darwin",
      architecture: "arm64",
      node: "v24.14.0",
      package_version: version,
      root: null,
      runtimes: ["codex", "claude-code", "cline"],
      scenarios: runtimeRecoveryScenarios,
      sqlite_integrity: runtimeRecoverySqliteFiles,
      relay_restart_count: 1,
      daemon_restart_count: 2,
    },
    adopter_workflow: {
      ok: true,
      architecture: "arm64",
      node: "v24.14.0",
      platform: "darwin",
      remote: collaborationEvidence(),
      scopes: scopeEvidence(),
    },
  };
}

export function validAuthenticatedCodexReport(): JsonObject {
  return {
    ok: true,
    authenticated: true,
    evidence_kind: "authenticated",
    gate: "authenticated-codex-host",
    codex_version: "codex-cli 1.2.3",
    codex_executable_sha256: "1".repeat(64),
    codex_code_mode_host_sha256: null,
    host_attestation: {
      expected_sha256_matched: true,
      macos_code_signature: {team_id: "ABCDE12345", verified: true},
    },
    workspace_write: {relative_path: "host-e2e.txt", sha256: "2".repeat(64)},
    hooks: {
      installed_handlers: 7,
      exact_entrypoint_handlers: 7,
      removed_handlers: 7,
      trust_bypass_warnings: 0,
    },
    runtime: {
      agent_id: "agent_fixture",
      agent_status: "idle",
      event_counts: {
        prompt_submit: 1,
        session_start: 1,
        tool_after: 1,
        tool_before: 1,
        turn_stop: 1,
      },
      fencing_epoch: 1,
      lease_mode: "write",
      session_count: 1,
    },
    privacy: {sqlite_integrity: true, sensitive_content_absent: true},
    cleanup: {
      credential_removed: true,
      hook_removed: true,
      lease_released: true,
      temporary_root_removed: true,
    },
  };
}

function validM7Report(
  packageName: string,
  tarballDigest: string,
  source: JsonObject,
  oracleDigest: string,
): JsonObject {
  return {
    schema_version: 1,
    ok: true,
    package: packageName,
    tarball_sha256: tarballDigest,
    source,
    candidate_runtime: {
      installed: true,
      package: packageName,
      tarball_sha256: tarballDigest,
    },
    package_lifecycle: {
      retained_release_candidate: true,
      tarball_sha256: tarballDigest,
    },
    toolchain: {
      platform: "darwin",
      architecture: "arm64",
      node: "v24.14.0",
      npm: "11.19.0",
    },
    oracle: {
      package: "agent-commons@0.4.0",
      source_commit: "a".repeat(40),
      artifact: "compatibility/oracle/frozen.tar.gz",
      sha256: oracleDigest,
    },
    gates: [
      {id: "typescript-source", command: "npm run check", passed: true},
      {
        id: "frozen-python-cli-manifest",
        command: "npm run test:compat:cli-manifest --workspace agent-commons",
        passed: true,
      },
      {
        id: "frozen-python-compatibility-matrix",
        command: "npm run test:compat:python --workspace agent-commons",
        passed: true,
      },
      {
        id: "exact-npm-package-lifecycle",
        command: "npm run test:package:install --workspace agent-commons",
        passed: true,
      },
    ],
  };
}

function validCompatibilityReport(version: string, oracleDigest: string): JsonObject {
  return {
    schemaVersion: 1,
    decision: "compatible_with_documented_extensions_and_safety_corrections",
    implementation: {
      package: "agent-commons",
      version,
      runtime: "node >=24 <25",
      pythonRuntimeRequired: false,
    },
    oracle: {
      package: "agent-commons",
      version: "0.4.0",
      sourceCommit: "a".repeat(40),
      artifact: "compatibility/oracle/frozen.tar.gz",
      sha256: oracleDigest,
      role: "black_box_test_oracle_only",
    },
    preservedContracts: ["Synthetic fixture contract."],
    gates: structuredClone(compatibilityGates),
    acceptedDifferences: [{
      id: "synthetic-fixture-difference",
      classification: "test_fixture",
      adr: "docs/adr/fixture.md",
      migrationNote: "docs/fixture-migration.md",
      versionDecision: "Synthetic fixture only.",
    }],
    knownLimitations: ["Synthetic fixture limitation."],
    scope: {
      independentTypeScriptProduct: true,
      t54ProductionCutover: false,
      pythonRetirement: false,
    },
  };
}

function validCandidateSbom(
  version: string,
  digest: string,
  source: JsonObject,
  packageJson: JsonObject,
  lockfile: JsonObject,
): JsonObject {
  return createReleaseSbom(lockfile, packageJson, {
    package: `agent-commons@${version}`,
    source: {
      commit: String(source["commit"]),
      lockfile_sha256: String(source["lockfile_sha256"]),
      tree: String(source["tree"]),
    },
    tarball: {name: `agent-commons-${version}.tgz`, sha256: digest},
  });
}

export interface EvidenceFixture {
  baseline: string;
  candidate: string;
  currentManifest: JsonObject;
  inputs: AdopterEvidenceInputs;
  kit: string;
  linuxArm: string;
  m7: string;
  output: string;
  repository: string;
  sbom: string;
}

export function updateKitConsole(
  fixture: EvidenceFixture,
  update: (manifest: JsonObject) => void,
): JsonObject {
  const consolePath = join(fixture.kit, "CONSOLE-ARTIFACT.json");
  const console = JSON.parse(readFileSync(consolePath, "utf8")) as JsonObject;
  update(console);
  writeJson(consolePath, console);
  const kitManifestPath = join(fixture.kit, "artifact-manifest.json");
  const kitManifest = JSON.parse(readFileSync(kitManifestPath, "utf8")) as JsonObject;
  const consoleSection = kitManifest["console"] as JsonObject;
  consoleSection["artifact_manifest_sha256"] = sha256(readFileSync(consolePath));
  consoleSection["files"] = console["files"];
  consoleSection["package"] = console["package"];
  writeJson(kitManifestPath, kitManifest);
  return console;
}

export function evidenceFixture(options: {
  baselineVersion?: string;
  currentVersion?: string;
  mutateCompatibility?: (report: JsonObject) => void;
  nestedRepositoryRoot?: boolean;
} = {}): EvidenceFixture {
  const root = mkdtempSync(join(tmpdir(), "commons-adopter-evidence-test-"));
  directories.push(root);
  const baselineVersion = options.baselineVersion ?? "0.5.0-alpha.2";
  const currentVersion = options.currentVersion ?? "0.5.0-alpha.3";
  const worktree = join(root, "repository");
  const repository = options.nestedRepositoryRoot ? join(worktree, "nested") : worktree;
  const packageRoot = join(repository, "packages", "agent-commons");
  const compatibilityRoot = join(repository, "compatibility", "reports");
  mkdirSync(packageRoot, {recursive: true});
  mkdirSync(compatibilityRoot, {recursive: true});
  const packageManifest = {
    name: "agent-commons",
    version: currentVersion,
    license: "Apache-2.0",
    engines: {node: ">=24 <25"},
    dependencies: {"fixture-dependency": "1.0.0"},
  };
  const packageLock = {
    lockfileVersion: 3,
    packages: {
      "packages/agent-commons": {
        version: currentVersion,
        dependencies: {"fixture-dependency": "1.0.0"},
      },
      "node_modules/fixture-dependency": {
        version: "1.0.0",
        license: "MIT",
      },
    },
  };
  writeJson(join(packageRoot, "package.json"), packageManifest);
  const oracle = Buffer.from("synthetic frozen oracle\n");
  mkdirSync(join(repository, "compatibility", "oracle"), {recursive: true});
  writeFileSync(join(repository, "compatibility", "oracle", "frozen.tar.gz"), oracle);
  const compatibility = validCompatibilityReport(currentVersion, sha256(oracle));
  options.mutateCompatibility?.(compatibility);
  writeJson(join(compatibilityRoot, `typescript-${currentVersion}.json`), compatibility);
  writeJson(join(repository, "compatibility", "source-baseline.json"), {
    schemaVersion: 1,
    distribution: {name: "agent-commons", version: "0.4.0"},
    oracle: {
      artifact: "compatibility/oracle/frozen.tar.gz",
      sha256: sha256(oracle),
      sourceCommit: "a".repeat(40),
    },
  });
  writeJson(join(repository, "compatibility", "migration-ledger.json"), {
    schemaVersion: 1,
    entries: [{
      source: "fixture",
      status: "implemented",
      implementedEvidence: ["Synthetic fixture evidence."],
    }],
  });
  mkdirSync(join(repository, "docs", "adr"), {recursive: true});
  writeFileSync(join(repository, "docs", "adr", "fixture.md"), "# Fixture ADR\n");
  writeFileSync(join(repository, "docs", "fixture-migration.md"), "# Fixture migration\n");
  writeJson(join(repository, "package-lock.json"), packageLock);
  git(worktree, "init", "--quiet");
  git(worktree, "config", "user.email", "fixture@example.invalid");
  git(worktree, "config", "user.name", "Fixture User");
  git(worktree, "add", ".");
  git(worktree, "commit", "--quiet", "-m", "fixture");
  const source = {
    commit: git(worktree, "rev-parse", "HEAD"),
    lockfile_sha256: sha256(readFileSync(join(repository, "package-lock.json"))),
    tree: git(worktree, "rev-parse", "HEAD^{tree}"),
  };
  const candidate = join(root, "candidate");
  const baseline = join(root, "baseline");
  mkdirSync(candidate);
  mkdirSync(baseline);
  const currentFilename = `agent-commons-${currentVersion}.tgz`;
  const currentTarball = Buffer.from("current exact package\n");
  const currentDigest = sha256(currentTarball);
  const currentManifest = {
    schema_version: 1,
    package: `agent-commons@${currentVersion}`,
    source,
    tarball: {
      bytes: currentTarball.length,
      name: currentFilename,
      sha256: currentDigest,
    },
  };
  writeFileSync(join(candidate, currentFilename), currentTarball);
  writeFileSync(join(candidate, "SHA256SUMS"), `${currentDigest}  ${currentFilename}\n`);
  writeJson(join(candidate, "RELEASE-CANDIDATE.json"), currentManifest);
  const sbom = join(candidate, `agent-commons-${currentVersion}.cdx.json`);
  writeJson(sbom, validCandidateSbom(
    currentVersion,
    currentDigest,
    source,
    packageManifest,
    packageLock,
  ));
  const baselineFilename = `agent-commons-${baselineVersion}.tgz`;
  const baselineTarball = Buffer.from("baseline exact package\n");
  const baselineDigest = sha256(baselineTarball);
  writeFileSync(join(baseline, baselineFilename), baselineTarball);
  writeFileSync(join(baseline, "SHA256SUMS"), `${baselineDigest}  ${baselineFilename}\n`);
  writeJson(join(baseline, "RELEASE-CANDIDATE.json"), {
    schema_version: 1,
    package: `agent-commons@${baselineVersion}`,
    source,
    tarball: {
      bytes: baselineTarball.length,
      name: baselineFilename,
      sha256: baselineDigest,
    },
  });
  const kit = join(root, "kit");
  mkdirSync(kit);
  mkdirSync(join(kit, "console-dist"));
  writeFileSync(join(kit, "agent-commons.tgz"), currentTarball);
  writeJson(join(kit, "RELEASE-CANDIDATE.json"), currentManifest);
  const consoleContents = Buffer.from("<!doctype html><div id=\"root\"></div>\n");
  writeFileSync(join(kit, "console-dist", "index.html"), consoleContents);
  const consoleFiles = [{
    path: "index.html",
    sha256: sha256(consoleContents),
    size_bytes: consoleContents.length,
  }];
  const consoleManifest = {
    schema_version: 1,
    artifact: "agent-commons-console",
    package: `@agent-commons/console@${currentVersion}`,
    source,
    build: {
      command: "npm run build --workspace @agent-commons/console",
      node: "v24.14.0",
      npm: "11.19.0",
    },
    files: consoleFiles,
  };
  writeJson(join(kit, "CONSOLE-ARTIFACT.json"), consoleManifest);
  writeJson(join(kit, "artifact-manifest.json"), {
    format: "agent-commons-self-hosting-context",
    version: 4,
    source,
    package: {
      bytes: currentTarball.length,
      original_filename: currentFilename,
      context_filename: "agent-commons.tgz",
      identity_manifest: "RELEASE-CANDIDATE.json",
      identity_manifest_sha256: sha256(readFileSync(join(kit, "RELEASE-CANDIDATE.json"))),
      identity: currentManifest,
      sha256: currentDigest,
    },
    console: {
      artifact_manifest: "CONSOLE-ARTIFACT.json",
      artifact_manifest_sha256: sha256(readFileSync(join(kit, "CONSOLE-ARTIFACT.json"))),
      package: consoleManifest.package,
      files: consoleFiles,
    },
  });
  const macos = join(root, "macos.json");
  const linuxArm = join(root, "linux-arm.json");
  const linuxX64 = join(root, "linux-x64.json");
  const m7 = join(root, "m7.json");
  const upgrade = join(root, "upgrade.json");
  const selfHosting = join(root, "self-hosting.json");
  const identity = {digest: currentDigest, package: currentManifest.package};
  writeJson(macos, validMacosReport(identity));
  writeJson(linuxArm, validLinuxReport("arm64", identity));
  writeJson(linuxX64, validLinuxReport("x64", identity));
  writeJson(m7, validM7Report(
    currentManifest.package,
    currentDigest,
    source,
    sha256(oracle),
  ));
  writeJson(upgrade, validUpgradeReport(
    {digest: currentDigest, package: currentManifest.package},
    {digest: baselineDigest, package: `agent-commons@${baselineVersion}`},
  ));
  writeJson(selfHosting, validSelfHostingReport(
    sha256(readFileSync(join(kit, "artifact-manifest.json"))),
    {digest: currentDigest, package: currentManifest.package},
    source.commit,
  ));
  const output = join(root, "evidence");
  return {
    baseline,
    candidate,
    currentManifest,
    inputs: {
      baselineCandidateDirectory: baseline,
      candidateDirectory: candidate,
      linuxReports: [linuxArm, linuxX64],
      m7Report: m7,
      macosReport: macos,
      outputDirectory: output,
      repositoryRoot: repository,
      selfHostingKit: kit,
      selfHostingReport: selfHosting,
      upgradeReport: upgrade,
    },
    kit,
    linuxArm,
    m7,
    output,
    repository,
    sbom,
  };
}


export function cleanupEvidenceFixtures(): void {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
}
