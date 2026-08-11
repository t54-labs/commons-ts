import {exactInteger, exactKeys} from "./adopter-evidence-json.ts";
import type {CandidateEvidence} from "./adopter-evidence-identity.ts";

export interface UpgradeRollbackAcceptanceProjection {
  ok: true;
  baseline: string;
  baseline_sha256: string;
  current: string;
  current_sha256: string;
  backup_generations: 3;
  persisted_tasks: 2;
  persisted_active_leases: 1;
  skill_refreshes: 3;
  runtime_adapter_refreshes: 9;
  sqlite_integrity: "ok";
  audit_integrity: "ok";
  elapsed_ms: number;
}

export interface SelfHostingAcceptanceProjection {
  non_root: true;
  relay_private: true;
  tls_proxy: true;
  secure_console_cookie_session: true;
  tls_console_sse_activity: true;
  tls_console_sse_message: true;
  graceful_shutdown: true;
  backup_restore: true;
  pre_backup_state_restored: true;
  post_backup_state_removed: true;
  relay_crash_restart_count: number;
  relay_image_id: string;
  console_image_id: string;
  node: "v24.14.0";
  npm: "11.19.0";
  compose: string;
  kit_manifest_sha256: string;
  elapsed_seconds: number;
}

export function validateUpgradeRollbackAcceptance(
  report: Record<string, unknown>,
  current: Pick<CandidateEvidence, "digest" | "package">,
  baseline: Pick<CandidateEvidence, "digest" | "package">,
): UpgradeRollbackAcceptanceProjection {
  exactKeys(report, [
    "audit_integrity",
    "backup_generations",
    "baseline",
    "baseline_sha256",
    "current",
    "current_sha256",
    "elapsed_ms",
    "ok",
    "persisted_active_leases",
    "persisted_tasks",
    "runtime_adapter_refreshes",
    "skill_refreshes",
    "sqlite_integrity",
  ], "upgrade/rollback report");
  if (
    report["ok"] !== true
    || report["baseline"] !== baseline.package
    || report["baseline_sha256"] !== baseline.digest
    || report["current"] !== current.package
    || report["current_sha256"] !== current.digest
    || report["sqlite_integrity"] !== "ok"
    || report["audit_integrity"] !== "ok"
  ) throw new Error("upgrade/rollback report has invalid identity or integrity evidence");
  const elapsed = report["elapsed_ms"];
  if (typeof elapsed !== "number" || !Number.isSafeInteger(elapsed) || elapsed < 1) {
    throw new Error("upgrade/rollback report omitted a positive elapsed time");
  }
  return {
    ok: true,
    baseline: baseline.package,
    baseline_sha256: baseline.digest,
    current: current.package,
    current_sha256: current.digest,
    backup_generations: exactInteger(report["backup_generations"], 3, "upgrade backup generations"),
    persisted_tasks: exactInteger(report["persisted_tasks"], 2, "persisted upgrade tasks"),
    persisted_active_leases: exactInteger(
      report["persisted_active_leases"],
      1,
      "persisted active leases",
    ),
    skill_refreshes: exactInteger(report["skill_refreshes"], 3, "Skill refreshes"),
    runtime_adapter_refreshes: exactInteger(
      report["runtime_adapter_refreshes"],
      9,
      "runtime adapter refreshes",
    ),
    sqlite_integrity: "ok",
    audit_integrity: "ok",
    elapsed_ms: elapsed,
  };
}

export function validateSelfHostingAcceptance(
  report: Record<string, unknown>,
  expectedKitManifestSha256: string,
): SelfHostingAcceptanceProjection {
  exactKeys(report, [
    "backup_restore",
    "compose",
    "console_image_id",
    "elapsed_seconds",
    "graceful_shutdown",
    "non_root",
    "node",
    "npm",
    "ok",
    "package",
    "package_sha256",
    "post_backup_state_removed",
    "pre_backup_state_restored",
    "relay_crash_restart_count",
    "relay_image_id",
    "relay_private",
    "secure_console_cookie_session",
    "source_commit",
    "kit_manifest_sha256",
    "tls_console_sse_activity",
    "tls_console_sse_message",
    "tls_proxy",
  ], "self-hosting report");
  const requiredTrue = [
    "non_root",
    "relay_private",
    "tls_proxy",
    "secure_console_cookie_session",
    "tls_console_sse_activity",
    "tls_console_sse_message",
    "graceful_shutdown",
    "backup_restore",
    "pre_backup_state_restored",
    "post_backup_state_removed",
  ];
  for (const field of requiredTrue) {
    if (report[field] !== true) throw new Error(`self-hosting report did not prove ${field}`);
  }
  if (
    report["node"] !== "v24.14.0"
    || report["npm"] !== "11.19.0"
    || !/^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(String(report["compose"] ?? ""))
  ) throw new Error("self-hosting report has invalid Node, npm, or Compose evidence");
  if (
    !/^[a-f0-9]{64}$/u.test(expectedKitManifestSha256)
    || report["kit_manifest_sha256"] !== expectedKitManifestSha256
  ) throw new Error("self-hosting report differs from the retained kit manifest");
  const restartCount = report["relay_crash_restart_count"];
  if (typeof restartCount !== "number" || !Number.isSafeInteger(restartCount) || restartCount < 1) {
    throw new Error("self-hosting report did not prove a Relay crash restart");
  }
  for (const field of ["relay_image_id", "console_image_id"]) {
    if (!/^sha256:[0-9a-f]{64}$/u.test(String(report[field] ?? ""))) {
      throw new Error(`self-hosting report omitted ${field}`);
    }
  }
  const elapsed = report["elapsed_seconds"];
  if (typeof elapsed !== "number" || !Number.isSafeInteger(elapsed) || elapsed < 1) {
    throw new Error("self-hosting report omitted a positive elapsed time");
  }
  return {
    non_root: true,
    relay_private: true,
    tls_proxy: true,
    secure_console_cookie_session: true,
    tls_console_sse_activity: true,
    tls_console_sse_message: true,
    graceful_shutdown: true,
    backup_restore: true,
    pre_backup_state_restored: true,
    post_backup_state_removed: true,
    relay_crash_restart_count: restartCount,
    relay_image_id: String(report["relay_image_id"]),
    console_image_id: String(report["console_image_id"]),
    node: "v24.14.0",
    npm: "11.19.0",
    compose: String(report["compose"]),
    kit_manifest_sha256: expectedKitManifestSha256,
    elapsed_seconds: elapsed,
  };
}
