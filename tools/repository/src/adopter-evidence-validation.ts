import {isDeepStrictEqual} from "node:util";
import {
  exactInteger,
  exactKeys,
  exactStringArray,
  object,
  type JsonObject,
} from "./adopter-evidence-json.ts";
import type {CandidateEvidence} from "./adopter-evidence-identity.ts";

export {
  type M7RunEvidenceProjection,
  validateM7RunEvidence,
} from "./adopter-evidence-m7-validation.ts";
export {
  type SelfHostingAcceptanceProjection,
  type UpgradeRollbackAcceptanceProjection,
  validateSelfHostingAcceptance,
  validateUpgradeRollbackAcceptance,
} from "./adopter-evidence-operational-validation.ts";

export interface CollaborationProjection {
  acknowledgements: 1;
  agents: 3;
  broadcasts: 1;
  direct_messages: 1;
  fencing_takeovers: 1;
  lease_conflicts: 1;
  lease_renewals: 1;
  runtimes: string[];
  tasks_completed: 1;
}

export interface ScopeProjection {
  disabled: true;
  local: true;
  local_agents: 1;
  network_canary_connections: 0;
}

export interface MacosAcceptanceProjection {
  ok: true;
  platform: "exact-package-darwin";
  architecture: "arm64";
  node: "v24.14.0";
  npm: "11.19.0";
  package: string;
  tarball_sha256: string;
  exact_tarball: true;
  retained_release_candidate: true;
  runtimes: string[];
  scenarios: string[];
  sqlite_integrity: string[];
  relay_restart_count: 1;
  daemon_restart_count: 2;
  installation: MacosInstallationProjection;
  collaboration: CollaborationProjection;
  scopes: ScopeProjection;
  authenticated_codex_native_host: boolean;
}

export interface MacosInstallationProjection {
  fresh_home: true;
  neutral_workspace: true;
  package: string;
  tarball_sha256: string;
  bins: string[];
  skills: string[];
  runtime_adapters: string[];
  doctor: {ok: true; connectivity_attempted: false};
  runtime_adapters_uninstalled: string[];
  npm_uninstall: true;
  bins_removed: string[];
}

export interface LinuxAcceptanceProjection {
  ok: true;
  platform: "linux";
  architecture: "arm64" | "x64";
  node: "v24.14.0";
  npm: "11.19.0";
  package: string;
  tarball_sha256: string;
  image: string;
  source_checkout_mounted: false;
  doctor_ok: true;
  skills: string[];
  runtime_adapters: string[];
  collaboration: CollaborationProjection;
  scopes: ScopeProjection;
  uninstall_ok: true;
}

export const claimedRuntimes = ["codex", "claude-code", "cline"] as const;

const linuxImages = {
  arm64: "node:24.14.0-bookworm-slim@sha256:b3e8b37cd3102ef30c77d039f15baffe72c18fa23058c6e18b75a2e2faaad2e3",
  x64: "node:24.14.0-bookworm-slim@sha256:4bd6219054c8bebcd26a66bfd8ca0bd6e1024b4b97474c59bb7ee3bbcbef4fe8",
} as const;

const runtimeRecoveryScenarios = [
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

const runtimeRecoverySqliteFiles = [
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

function validateCollaboration(
  value: unknown,
  platform: "Linux" | "macOS",
): CollaborationProjection {
  const collaboration = object(value, `${platform} collaboration evidence`);
  exactKeys(collaboration, [
    "acknowledgements",
    "agents",
    "broadcasts",
    "direct_messages",
    "fencing_takeovers",
    "lease_conflicts",
    "lease_renewals",
    "runtimes",
    "tasks_completed",
  ], `${platform} collaboration evidence`);
  return {
    acknowledgements: exactInteger(collaboration["acknowledgements"], 1, `${platform} acknowledgements`),
    agents: exactInteger(collaboration["agents"], 3, `${platform} collaborating agents`),
    broadcasts: exactInteger(collaboration["broadcasts"], 1, `${platform} broadcasts`),
    direct_messages: exactInteger(collaboration["direct_messages"], 1, `${platform} direct messages`),
    fencing_takeovers: exactInteger(collaboration["fencing_takeovers"], 1, `${platform} fencing takeovers`),
    lease_conflicts: exactInteger(collaboration["lease_conflicts"], 1, `${platform} lease conflicts`),
    lease_renewals: exactInteger(collaboration["lease_renewals"], 1, `${platform} lease renewals`),
    runtimes: exactStringArray(
      collaboration["runtimes"],
      claimedRuntimes,
      `${platform} collaboration runtimes`,
    ),
    tasks_completed: exactInteger(collaboration["tasks_completed"], 1, `${platform} completed tasks`),
  };
}

function validateScopes(value: unknown, platform: "Linux" | "macOS"): ScopeProjection {
  const scopes = object(value, `${platform} scope evidence`);
  exactKeys(
    scopes,
    ["disabled", "local", "local_agents", "network_canary_connections"],
    `${platform} scope evidence`,
  );
  if (scopes["disabled"] !== true || scopes["local"] !== true) {
    throw new Error(`${platform} report omitted local or disabled scope evidence`);
  }
  return {
    disabled: true,
    local: true,
    local_agents: exactInteger(scopes["local_agents"], 1, `${platform} local agents`),
    network_canary_connections: exactInteger(
      scopes["network_canary_connections"],
      0,
      `${platform} network canary connections`,
    ),
  };
}

export function validateLinuxAcceptance(
  report: Record<string, unknown>,
  current: Pick<CandidateEvidence, "digest" | "package">,
): LinuxAcceptanceProjection {
  exactKeys(report, [
    "architecture",
    "collaboration",
    "doctor_ok",
    "image",
    "node",
    "npm",
    "ok",
    "package",
    "platform",
    "runtime_adapters",
    "scopes",
    "skills",
    "source_checkout_mounted",
    "tarball_sha256",
    "uninstall_ok",
  ], "Linux clean-room report");
  const architecture = report["architecture"];
  if (architecture !== "arm64" && architecture !== "x64") {
    throw new Error("Linux clean-room report has an unsupported architecture");
  }
  if (
    report["ok"] !== true
    || report["platform"] !== "linux"
    || report["node"] !== "v24.14.0"
    || report["npm"] !== "11.19.0"
    || report["image"] !== linuxImages[architecture]
    || report["package"] !== current.package
    || report["tarball_sha256"] !== current.digest
    || report["source_checkout_mounted"] !== false
    || report["doctor_ok"] !== true
    || report["uninstall_ok"] !== true
  ) throw new Error("Linux clean-room report has invalid identity, isolation, or toolchain evidence");
  const skills = exactStringArray(report["skills"], claimedRuntimes, "Linux Skills evidence");
  const runtimeAdapters = exactStringArray(
    report["runtime_adapters"],
    claimedRuntimes,
    "Linux runtime adapter evidence",
  );
  return {
    ok: true,
    platform: "linux",
    architecture,
    node: "v24.14.0",
    npm: "11.19.0",
    package: current.package,
    tarball_sha256: current.digest,
    image: linuxImages[architecture],
    source_checkout_mounted: false,
    doctor_ok: true,
    skills,
    runtime_adapters: runtimeAdapters,
    collaboration: validateCollaboration(report["collaboration"], "Linux"),
    scopes: validateScopes(report["scopes"], "Linux"),
    uninstall_ok: true,
  };
}

function validateAuthenticatedCodexIdentity(authenticated: JsonObject): void {
  const codeModeDigest = authenticated["codex_code_mode_host_sha256"];
  if (
    authenticated["ok"] !== true
    || authenticated["authenticated"] !== true
    || authenticated["evidence_kind"] !== "authenticated"
    || authenticated["gate"] !== "authenticated-codex-host"
    || typeof authenticated["codex_version"] !== "string"
    || !/^codex-cli\s+\S+$/u.test(authenticated["codex_version"])
    || !/^[a-f0-9]{64}$/u.test(String(authenticated["codex_executable_sha256"] ?? ""))
    || (codeModeDigest !== null && !/^[a-f0-9]{64}$/u.test(String(codeModeDigest ?? "")))
  ) throw new Error("authenticated Codex evidence is invalid");
}

function validateAuthenticatedCodexAttestation(authenticated: JsonObject): void {
  const attestation = object(authenticated["host_attestation"], "Codex host attestation");
  exactKeys(attestation, ["expected_sha256_matched", "macos_code_signature"], "Codex host attestation");
  const signature = object(attestation["macos_code_signature"], "Codex macOS signature");
  exactKeys(signature, ["team_id", "verified"], "Codex macOS signature");
  if (
    attestation["expected_sha256_matched"] !== true
    || signature["verified"] !== true
    || !/^[A-Z0-9]{10}$/u.test(String(signature["team_id"] ?? ""))
  ) throw new Error("authenticated Codex host attestation is invalid");
}

function validateAuthenticatedCodexWorkspace(authenticated: JsonObject): void {
  const workspaceWrite = object(authenticated["workspace_write"], "Codex workspace write");
  exactKeys(workspaceWrite, ["relative_path", "sha256"], "Codex workspace write");
  if (
    workspaceWrite["relative_path"] !== "host-e2e.txt"
    || !/^[a-f0-9]{64}$/u.test(String(workspaceWrite["sha256"] ?? ""))
  ) throw new Error("authenticated Codex workspace evidence is invalid");
}

function validateAuthenticatedCodexHooks(authenticated: JsonObject): void {
  const hooks = object(authenticated["hooks"], "Codex hook evidence");
  exactKeys(
    hooks,
    ["exact_entrypoint_handlers", "installed_handlers", "removed_handlers", "trust_bypass_warnings"],
    "Codex hook evidence",
  );
  if (
    hooks["installed_handlers"] !== 7
    || hooks["exact_entrypoint_handlers"] !== 7
    || hooks["removed_handlers"] !== 7
    || !Number.isSafeInteger(hooks["trust_bypass_warnings"])
    || Number(hooks["trust_bypass_warnings"]) < 0
  ) throw new Error("authenticated Codex hook evidence is invalid");
}

function validateAuthenticatedCodexRuntime(authenticated: JsonObject): void {
  const runtime = object(authenticated["runtime"], "authenticated Codex runtime evidence");
  exactKeys(
    runtime,
    ["agent_id", "agent_status", "event_counts", "fencing_epoch", "lease_mode", "session_count"],
    "authenticated Codex runtime evidence",
  );
  if (
    typeof runtime["agent_id"] !== "string"
    || !runtime["agent_id"]
    || runtime["agent_status"] !== "idle"
    || runtime["lease_mode"] !== "write"
    || runtime["session_count"] !== 1
    || !Number.isSafeInteger(runtime["fencing_epoch"])
    || Number(runtime["fencing_epoch"]) < 1
  ) throw new Error("authenticated Codex runtime evidence is invalid");
  const eventCounts = object(runtime["event_counts"], "authenticated Codex event counts");
  exactKeys(
    eventCounts,
    ["prompt_submit", "session_start", "tool_after", "tool_before", "turn_stop"],
    "authenticated Codex event counts",
  );
  if (Object.values(eventCounts).some((count) => count !== 1)) {
    throw new Error("authenticated Codex event counts are invalid");
  }
}

function validateAuthenticatedCodexCleanup(authenticated: JsonObject): void {
  const privacy = object(authenticated["privacy"], "authenticated Codex privacy evidence");
  exactKeys(privacy, ["sensitive_content_absent", "sqlite_integrity"], "authenticated Codex privacy evidence");
  if (privacy["sqlite_integrity"] !== true || privacy["sensitive_content_absent"] !== true) {
    throw new Error("authenticated Codex privacy evidence is invalid");
  }
  const cleanup = object(authenticated["cleanup"], "authenticated Codex cleanup evidence");
  exactKeys(
    cleanup,
    ["credential_removed", "hook_removed", "lease_released", "temporary_root_removed"],
    "authenticated Codex cleanup evidence",
  );
  if (Object.values(cleanup).some((entry) => entry !== true)) {
    throw new Error("authenticated Codex cleanup evidence is invalid");
  }
}

function validateAuthenticatedCodex(value: unknown): void {
  const authenticated = object(value, "authenticated Codex evidence");
  exactKeys(authenticated, [
    "authenticated",
    "cleanup",
    "codex_code_mode_host_sha256",
    "codex_executable_sha256",
    "codex_version",
    "evidence_kind",
    "gate",
    "hooks",
    "host_attestation",
    "ok",
    "privacy",
    "runtime",
    "workspace_write",
  ], "authenticated Codex evidence");
  validateAuthenticatedCodexIdentity(authenticated);
  validateAuthenticatedCodexAttestation(authenticated);
  validateAuthenticatedCodexWorkspace(authenticated);
  validateAuthenticatedCodexHooks(authenticated);
  validateAuthenticatedCodexRuntime(authenticated);
  validateAuthenticatedCodexCleanup(authenticated);
}

function macosCandidateVersion(
  report: JsonObject,
  current: Pick<CandidateEvidence, "digest" | "package">,
): string {
  const packageMatch = /^agent-commons@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/u.exec(
    current.package,
  );
  if (
    report["ok"] !== true
    || report["exact_tarball"] !== true
    || report["retained_release_candidate"] !== true
    || report["npm"] !== "11.19.0"
    || report["package"] !== current.package
    || report["tarball_sha256"] !== current.digest
    || !/^[a-f0-9]{64}$/u.test(current.digest)
    || !packageMatch?.[1]
  ) throw new Error("macOS report has invalid candidate, installation, or npm evidence");
  return packageMatch[1];
}

function validateMacosInstallation(
  value: unknown,
  current: Pick<CandidateEvidence, "digest" | "package">,
): MacosInstallationProjection {
  const installation = object(value, "macOS installation evidence");
  exactKeys(installation, [
    "bins",
    "bins_removed",
    "doctor",
    "fresh_home",
    "neutral_workspace",
    "npm_uninstall",
    "package",
    "runtime_adapters",
    "runtime_adapters_uninstalled",
    "skills",
    "tarball_sha256",
  ], "macOS installation evidence");
  if (
    installation["fresh_home"] !== true
    || installation["neutral_workspace"] !== true
    || installation["npm_uninstall"] !== true
    || installation["package"] !== current.package
    || installation["tarball_sha256"] !== current.digest
  ) throw new Error("macOS installation evidence is not bound to the exact candidate");
  const installationBins = exactStringArray(
    installation["bins"],
    ["commons", "commonsd"],
    "macOS installed bins",
  );
  const installationSkills = exactStringArray(
    installation["skills"],
    claimedRuntimes,
    "macOS installed Skills",
  );
  const installationAdapters = exactStringArray(
    installation["runtime_adapters"],
    claimedRuntimes,
    "macOS installed runtime adapters",
  );
  const uninstalledAdapters = exactStringArray(
    installation["runtime_adapters_uninstalled"],
    claimedRuntimes,
    "macOS uninstalled runtime adapters",
  );
  const removedBins = exactStringArray(
    installation["bins_removed"],
    ["commons", "commonsd"],
    "macOS removed bins",
  );
  const doctor = object(installation["doctor"], "macOS offline Doctor evidence");
  exactKeys(doctor, ["connectivity_attempted", "ok"], "macOS offline Doctor evidence");
  if (doctor["ok"] !== true || doctor["connectivity_attempted"] !== false) {
    throw new Error("macOS Doctor did not prove offline disabled-scope operation");
  }
  return {
    fresh_home: true,
    neutral_workspace: true,
    package: current.package,
    tarball_sha256: current.digest,
    bins: installationBins,
    skills: installationSkills,
    runtime_adapters: installationAdapters,
    doctor: {ok: true, connectivity_attempted: false},
    runtime_adapters_uninstalled: uninstalledAdapters,
    npm_uninstall: true,
    bins_removed: removedBins,
  };
}

function validateMacosRuntimeMatrix(value: unknown, packageVersion: string): {
  daemonRestartCount: 2;
  relayRestartCount: 1;
  runtimes: string[];
  scenarios: string[];
  sqliteIntegrity: string[];
} {
  const matrix = object(value, "macOS runtime matrix");
  exactKeys(matrix, [
    "architecture",
    "daemon_restart_count",
    "node",
    "ok",
    "package_version",
    "platform",
    "relay_restart_count",
    "root",
    "runtimes",
    "scenarios",
    "sqlite_integrity",
  ], "macOS runtime matrix");
  if (
    matrix["ok"] !== true
    || matrix["platform"] !== "exact-package-darwin"
    || matrix["architecture"] !== "arm64"
    || matrix["node"] !== "v24.14.0"
    || matrix["package_version"] !== packageVersion
    || matrix["root"] !== null
  ) throw new Error("macOS report has an unexpected runtime matrix or Node toolchain");
  const runtimes = exactStringArray(matrix["runtimes"], claimedRuntimes, "macOS runtimes");
  const scenarios = exactStringArray(matrix["scenarios"], runtimeRecoveryScenarios, "macOS recovery scenarios");
  const sqliteIntegrity = exactStringArray(
    matrix["sqlite_integrity"],
    runtimeRecoverySqliteFiles,
    "macOS SQLite integrity evidence",
  );
  const relayRestartCount = exactInteger(matrix["relay_restart_count"], 1, "macOS Relay restart count");
  const daemonRestartCount = exactInteger(matrix["daemon_restart_count"], 2, "macOS daemon restart count");
  return {daemonRestartCount, relayRestartCount, runtimes, scenarios, sqliteIntegrity};
}

function validateMacosAdopterWorkflow(value: unknown): {
  collaboration: CollaborationProjection;
  scopes: ScopeProjection;
} {
  const adopter = object(value, "macOS adopter workflow");
  exactKeys(
    adopter,
    ["architecture", "node", "ok", "platform", "remote", "scopes"],
    "macOS adopter workflow",
  );
  if (
    adopter["ok"] !== true
    || adopter["architecture"] !== "arm64"
    || adopter["node"] !== "v24.14.0"
    || adopter["platform"] !== "darwin"
  ) throw new Error("macOS adopter workflow has invalid platform or Node evidence");
  return {
    collaboration: validateCollaboration(adopter["remote"], "macOS"),
    scopes: validateScopes(adopter["scopes"], "macOS"),
  };
}

export function validateMacosAcceptance(
  report: Record<string, unknown>,
  current: Pick<CandidateEvidence, "digest" | "package">,
): MacosAcceptanceProjection {
  exactKeys(
    report,
    [
      "adopter_workflow",
      ...(report["authenticated_codex"] === undefined ? [] : ["authenticated_codex"]),
      "exact_tarball",
      "installation",
      "matrix",
      "npm",
      "ok",
      "package",
      "retained_release_candidate",
      "tarball_sha256",
    ],
    "macOS exact-package report",
  );
  const packageVersion = macosCandidateVersion(report, current);
  const installation = validateMacosInstallation(report["installation"], current);
  const matrix = validateMacosRuntimeMatrix(report["matrix"], packageVersion);
  const adopter = validateMacosAdopterWorkflow(report["adopter_workflow"]);
  const authenticated = report["authenticated_codex"] !== undefined;
  if (authenticated) validateAuthenticatedCodex(report["authenticated_codex"]);
  return {
    ok: true,
    platform: "exact-package-darwin",
    architecture: "arm64",
    node: "v24.14.0",
    npm: "11.19.0",
    package: current.package,
    tarball_sha256: current.digest,
    exact_tarball: true,
    retained_release_candidate: true,
    runtimes: matrix.runtimes,
    scenarios: matrix.scenarios,
    sqlite_integrity: matrix.sqliteIntegrity,
    relay_restart_count: matrix.relayRestartCount,
    daemon_restart_count: matrix.daemonRestartCount,
    installation,
    collaboration: adopter.collaboration,
    scopes: adopter.scopes,
    authenticated_codex_native_host: authenticated,
  };
}

export function hasProcessIsolatedRuntimeIdentity(
  reports: Array<Pick<MacosAcceptanceProjection | LinuxAcceptanceProjection, "collaboration">>,
): boolean {
  return reports.every(
    (report) => isDeepStrictEqual(report.collaboration.runtimes, claimedRuntimes)
      && report.collaboration.agents === 3
      && report.collaboration.tasks_completed === 1,
  );
}
