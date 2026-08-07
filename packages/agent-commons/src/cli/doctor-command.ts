import {randomUUID} from "node:crypto";
import {existsSync} from "node:fs";
import {join, resolve} from "node:path";
import {createRelayClient} from "../client/index.js";
import {ensureDefaultCommonsConfig} from "../config/index.js";
import type {
  CommonsEnvironment,
  CommonsPaths,
  IdentityProfileStore,
  RemoteConfigStore,
  ScopeManager,
} from "../config/index.js";
import {daemonStatus, daemonSubscriptions} from "../daemon/index.js";
import {diagnoseCommons, renderDoctorReport} from "../diagnostics/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {backupSqliteDatabase} from "../storage/index.js";
import {parseOptions} from "./argv.js";

export interface DoctorCommandDependencies {
  cwd: string;
  environment: CommonsEnvironment;
  identity: IdentityProfileStore;
  paths: CommonsPaths;
  remotes: RemoteConfigStore;
  scope: ScopeManager;
  version: string;
  jsonRequested: boolean;
  cliEntrypoint?: string;
  local(): {coordinator: LocalCoordinator; close(): void};
}

export interface DoctorCommandResult {
  value: unknown;
  exitCode: number;
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : {};
}

function diagnosticCount(value: unknown): number | null {
  return Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : null;
}

export async function executeDoctorCommand(
  argv: readonly string[],
  dependencies: DoctorCommandDependencies,
): Promise<DoctorCommandResult> {
  const usage = "usage: commons doctor [--fix] [--project-dir PROJECT_DIR] [--strict]";
  if (argv.length === 1 && (argv[0] === "-h" || argv[0] === "--help")) {
    return {value: usage, exitCode: 0};
  }
  const options = parseOptions(
    argv,
    [
      {name: "--fix", flag: true},
      {name: "--project-dir"},
      {name: "--strict", flag: true},
    ],
    usage,
  );
  const workspace = resolve(options["project_dir"] ?? dependencies.cwd);
  const repaired: string[] = [];
  const backups: Record<string, string> = {};
  if (options["fix"] === "true") {
    dependencies.scope.resolve(workspace);
    if (existsSync(dependencies.paths.localDatabase)) {
      const timestamp = new Date().toISOString().replaceAll(/[^0-9A-Za-z]/gu, "");
      const destination = join(
        dependencies.paths.state,
        "backups",
        `commons-${timestamp}-${randomUUID().slice(0, 12)}.db`,
      );
      await backupSqliteDatabase(dependencies.paths.localDatabase, destination);
      backups["local_database"] = destination;
      repaired.push(`backed up local database to ${destination}`);
    }
    const session = dependencies.local();
    try {
      session.coordinator.reconcileBoard();
    } finally {
      session.close();
    }
    repaired.push("initialized local state and synchronized filesystem Board");
    const config = ensureDefaultCommonsConfig(dependencies.paths);
    repaired.push(`ensured private Commons config at ${config.path}`);
  }

  const report = await diagnoseCommons({
    paths: dependencies.paths,
    identity: dependencies.identity,
    remotes: dependencies.remotes,
    scope: dependencies.scope,
    version: dependencies.version,
    workspace,
    environment: dependencies.environment,
    currentExecutable: dependencies.cliEntrypoint ?? process.argv[1] ?? null,
    repaired,
    backups,
    checkRemote: async (remote, project) => {
      const client = createRelayClient({
        config: dependencies.remotes,
        remote,
        project,
        environment: dependencies.environment,
        timeoutMs: 2_000,
        retryDelaysMs: [],
        userAgent: `Commons/${dependencies.version}`,
      });
      try {
        return await client.status(project);
      } finally {
        await client.close();
      }
    },
    checkDaemon: async () => {
      const daemon = await daemonStatus({
        paths: dependencies.paths,
        environment: dependencies.environment,
      });
      const diagnostic = await daemonSubscriptions({
        paths: dependencies.paths,
        environment: dependencies.environment,
      });
      const subscriptions = record(diagnostic["subscriptions"]);
      const subscriptionErrorCode = !daemon.http_healthy
        ? "daemon_unhealthy"
        : typeof subscriptions["readiness_error_code"] === "string"
          ? subscriptions["readiness_error_code"]
          : typeof subscriptions["registry_error_code"] === "string"
            ? subscriptions["registry_error_code"]
            : diagnostic["capability_incompatible"] === true
              ? "subscription_capability_incompatible"
              : diagnostic["ready"] === true
                ? null
                : "subscription_status_unavailable";
      return {
        ...daemon,
        subscriptions_capable: diagnostic["capable"] === true,
        subscriptions_ready: diagnostic["ready"] === true,
        subscription_error_code: subscriptionErrorCode,
        subscription_configured: diagnosticCount(subscriptions["configured"]),
        subscription_running: diagnosticCount(subscriptions["running"]),
        subscription_reconnecting: diagnosticCount(subscriptions["reconnecting"]),
        subscription_degraded: diagnosticCount(subscriptions["degraded"]),
      };
    },
  });
  return {
    value: dependencies.jsonRequested ? report : renderDoctorReport(report),
    exitCode: options["strict"] === "true" && !report.ok ? 2 : 0,
  };
}
