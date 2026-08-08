import Database from "better-sqlite3";
import {createHash} from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import {homedir} from "node:os";
import {delimiter, isAbsolute, join, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {BOARD_SUBDIRECTORIES} from "../board/index.js";
import {clineBootstrapRulePath, skillInstallationLayout} from "../config/index.js";
import type {
  CommonsEnvironment,
  CommonsPaths,
  IdentityProfileStore,
  RemoteConfigStore,
  RemoteDefinition,
  ResolvedScope,
  SkillLayoutRoots,
  ScopeManager,
} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {redactSecrets} from "../core/index.js";
import {inspectRuntimeAdapterHint} from "../runtime/index.js";
import {
  createClaudeRuntimeHookCommand,
  createClineRuntimeHookCommand,
  createCodexRuntimeHookCommands,
  inspectClaudeRuntimeHookDisablement,
  inspectClaudeRuntimeHooks,
  inspectClineRuntimeHooks,
  inspectCodexRuntimeHooks,
} from "../runtime-adapters/index.js";
import {
  LOCAL_EXTENSION_SCHEMA_COLUMNS,
  LOCAL_EXTENSION_SCHEMA_VERSION,
  LOCAL_SCHEMA_COLUMNS,
  LOCAL_SCHEMA_VERSION,
  RELAY_MIGRATION_MARKERS,
  RELAY_SCHEMA_COLUMNS,
} from "../storage/index.js";

export type DoctorScope = ResolvedScope | {mode: "invalid"; workspace: string; error: string};

export interface DoctorNodeReport {
  version: string;
  executable: string;
  supported: boolean;
  required: ">=24 <25";
}

export interface DoctorPackageReport {
  name: "agent-commons";
  version: string;
  node: DoctorNodeReport;
}

export interface DoctorPathInspection {
  path: string;
  exists: boolean;
  kind: "directory" | "file" | "other" | null;
  mode: string | null;
  private: boolean | null;
  readable: boolean | null;
  writable: boolean | null;
  executable: boolean | null;
  error: string | null;
}

export interface DoctorPathsReport {
  home: DoctorPathInspection;
  state: DoctorPathInspection;
  artifacts: DoctorPathInspection;
  runtime_tests: DoctorPathInspection;
  relay: DoctorPathInspection;
  logs: DoctorPathInspection;
  bin: DoctorPathInspection;
  config: DoctorPathInspection;
  remotes: DoctorPathInspection;
  user: DoctorPathInspection;
  cursors: DoctorPathInspection;
  relay_database: DoctorPathInspection;
  remote_subscriptions: DoctorPathInspection;
  daemon_pid: DoctorPathInspection;
  daemon_token: DoctorPathInspection;
}

export interface DoctorDatabaseReport {
  path: string;
  exists: boolean;
  compatible: boolean | null;
  schema_version: number | null;
  supported_schema_version: number;
  typescript_schema_version: number | null;
  supported_typescript_schema_version: number;
  migration_required: boolean;
  integrity_check: string | null;
  permissions: DoctorPathInspection;
  error?: string;
}

export interface DoctorRelayDatabaseReport {
  path: string;
  exists: boolean;
  compatible: boolean | null;
  migration_model: "idempotent-shape";
  migration_required: boolean;
  differences: string[];
  integrity_check: string | null;
  permissions: DoctorPathInspection;
  error?: string;
}

export interface DoctorBoardReport {
  path: string;
  exists: boolean;
  required: boolean;
  subdirs: Record<string, boolean>;
  status_file_exists: boolean;
  permissions: DoctorPathInspection;
}

export interface DoctorDaemonReport extends Partial<DoctorDaemonStatus> {
  required: boolean;
  checked: boolean;
  subscription_targets: number;
  error?: string;
}

export interface DoctorExecutableCandidate {
  path: string;
  real_path: string;
  kind: "node" | "python" | "unknown";
}

export interface DoctorCliReport {
  current_path: string | null;
  current_real_path: string | null;
  path: string | null;
  resolved_path: string | null;
  available_in_path: boolean;
  shim_path: string;
  shim_exists: boolean;
  recommended: string | null;
  shadowed: boolean;
  path_candidates: DoctorExecutableCandidate[];
  legacy_python_paths: string[];
  migration_required: boolean;
}

export interface DoctorRemoteEntry {
  name: string;
  url: string | null;
  project: string | null;
  token_env: string;
  token_file_configured: boolean;
  token_file_permissions: DoctorPathInspection | null;
  console_token_configured: boolean;
  console_token_file_permissions: DoctorPathInspection | null;
}

export interface DoctorRemotesReport {
  path: string;
  configured: number;
  selected: string | null;
  selected_project: string | null;
  credential_available: boolean | null;
  credential_source?: string | null;
  entries: DoctorRemoteEntry[];
}

export interface DoctorSkillLocation {
  path: string;
  installed: boolean;
  sha256: string | null;
  up_to_date: boolean;
}

export interface DoctorSkillRuntimeReport {
  user_path: string;
  project_path: string;
  user_installed: boolean;
  project_installed: boolean;
  user_sha256: string | null;
  project_sha256: string | null;
  expected_sha256: string | null;
  user_up_to_date: boolean;
  project_up_to_date: boolean;
  alternatives: DoctorSkillLocation[];
  duplicates: string[];
}

export interface DoctorClineRuleReport {
  source: string | null;
  source_sha256: string | null;
  user_path: string;
  project_path: string;
  user_installed: boolean;
  project_installed: boolean;
  user_sha256: string | null;
  project_sha256: string | null;
  user_up_to_date: boolean;
  project_up_to_date: boolean;
}

export interface DoctorSkillsReport {
  source: string | null;
  source_sha256: string | null;
  codex: DoctorSkillRuntimeReport;
  claude: DoctorSkillRuntimeReport;
  cline: DoctorSkillRuntimeReport;
  cline_rule: DoctorClineRuleReport;
  duplicates: string[];
}

export interface DoctorRuntimeReport {
  command: string;
  available: boolean;
  path: string | null;
  paths: string[];
}

export interface DoctorRuntimeAdapterReport {
  configured: boolean;
  installed: boolean;
  identity_hint: boolean;
  identity_status: "available" | "invalid" | "not_provided";
  identity_source: "COMMONS_AGENT_RUNTIME" | null;
  runtime: string;
  status: "available" | "not_implemented";
  enforcement: "configured-lifecycle-hooks" | "skill-only";
  execution_status: "configured_disabled" | "configured_unverified" | "not_configured";
  trust_status: "required_unverified" | "not_applicable";
  hook_scope: "user" | "project" | null;
  hook_path: string | null;
  up_to_date: boolean;
  requires_trust: boolean;
  disabled_by: string[];
}

export interface DoctorRuntimeAdaptersReport {
  codex: DoctorRuntimeAdapterReport;
  claude: DoctorRuntimeAdapterReport;
  cline: DoctorRuntimeAdapterReport;
}

export interface DoctorConnectivityReport {
  attempted: boolean;
  reason?: string;
  ok?: boolean;
  remote?: string;
  project?: string;
  url?: string | null;
  service?: unknown;
  error?: string;
}

export interface DoctorCounts {
  agents: number;
  tasks: number;
  active_leases: number;
  unread_messages: number;
}

export interface DoctorUserReport {
  configured: boolean;
  name: string | null;
  slug: string | null;
  source?: string | null;
  config?: string;
  error?: string;
}

export interface DoctorConnectivityStatus {
  ok: boolean;
  remote: string;
  project: string;
  url?: string;
  health?: Record<string, unknown>;
  authenticated?: Record<string, unknown>;
}

export interface DoctorDaemonStatus {
  pid: number | null;
  pid_file: string;
  pid_alive: boolean;
  http_healthy: boolean;
  url: string;
  subscriptions_capable: boolean;
  subscriptions_ready: boolean;
  subscription_error_code: string | null;
  subscription_configured: number | null;
  subscription_running: number | null;
  subscription_reconnecting: number | null;
  subscription_degraded: number | null;
}

export interface DoctorOptions {
  paths: CommonsPaths;
  identity: IdentityProfileStore;
  remotes: RemoteConfigStore;
  scope: ScopeManager;
  version: string;
  workspace: string;
  environment?: CommonsEnvironment;
  currentExecutable?: string | null;
  platform?: NodeJS.Platform;
  nodeVersion?: string;
  nodeExecutable?: string;
  userHome?: string;
  skillSource?: string;
  repaired?: readonly string[];
  backups?: Readonly<Record<string, string>>;
  checkRemote?(remote: string, project: string): Promise<DoctorConnectivityStatus>;
  checkDaemon?(): Promise<DoctorDaemonStatus>;
}

export interface DoctorReport {
  ok: boolean;
  mode: "filesystem-first";
  mcp_required: false;
  package: DoctorPackageReport;
  scope: DoctorScope;
  user: DoctorUserReport;
  config: string;
  paths: DoctorPathsReport;
  db: DoctorDatabaseReport;
  relay_db: DoctorRelayDatabaseReport;
  board: DoctorBoardReport;
  daemon: DoctorDaemonReport;
  cli: DoctorCliReport;
  remotes: DoctorRemotesReport;
  skills: DoctorSkillsReport;
  runtimes: Record<"claude" | "cline" | "codex", DoctorRuntimeReport>;
  runtime_adapters: DoctorRuntimeAdaptersReport;
  connectivity: DoctorConnectivityReport;
  counts: DoctorCounts;
  errors: string[];
  warnings: string[];
  repaired: string[];
  backups: Record<string, string>;
}

interface IssueCollector {
  errors: string[];
  warnings: string[];
}

interface DatabaseVersions {
  schema: number | null;
  extension: number | null;
}

interface CredentialCheck {
  available: boolean;
  source: string | null;
  invalid: boolean;
}

const expectedPrivateMode = 0o077;

function pushUnique(target: string[], message: string): void {
  if (!target.includes(message)) target.push(message);
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return redactSecrets(raw).value;
}

function pathMode(mode: number): string {
  return `0o${(mode & 0o777).toString(8).padStart(3, "0")}`;
}

function inspectPath(path: string, platform: NodeJS.Platform): DoctorPathInspection {
  let metadata;
  try {
    metadata = statSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") {
      return {
        path,
        exists: false,
        kind: null,
        mode: null,
        private: null,
        readable: null,
        writable: null,
        executable: null,
        error: null,
      };
    }
    return {
      path,
      exists: false,
      kind: null,
      mode: null,
      private: null,
      readable: false,
      writable: false,
      executable: false,
      error: errorMessage(error),
    };
  }
  const canAccess = (mode: number): boolean => {
    try {
      accessSync(path, mode);
      return true;
    } catch {
      return false;
    }
  };
  const kind = metadata.isDirectory() ? "directory" : metadata.isFile() ? "file" : "other";
  return {
    path,
    exists: true,
    kind,
    mode: platform === "win32" ? null : pathMode(metadata.mode),
    private: platform === "win32" ? null : (metadata.mode & expectedPrivateMode) === 0,
    readable: canAccess(constants.R_OK),
    writable: canAccess(constants.W_OK),
    executable: kind === "directory" ? canAccess(constants.X_OK) : null,
    error: null,
  };
}

function checkPrivatePath(
  path: string,
  label: string,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): DoctorPathInspection {
  const inspection = inspectPath(path, platform);
  if (inspection.error) {
    pushUnique(issues.errors, `${label} cannot be inspected: ${path}: ${inspection.error}`);
  }
  if (inspection.exists && inspection.private === false) {
    pushUnique(
      issues.warnings,
      `${label} permissions are broader than owner-only: ${path} (${inspection.mode ?? "unknown"})`,
    );
  }
  if (inspection.exists && inspection.readable === false) {
    pushUnique(issues.errors, `${label} is not readable: ${path}`);
  }
  if (inspection.exists && inspection.writable === false) {
    pushUnique(issues.warnings, `${label} is not writable: ${path}`);
  }
  if (inspection.kind === "directory" && inspection.executable === false) {
    pushUnique(issues.errors, `${label} cannot be traversed: ${path}`);
  }
  return inspection;
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function sha256(path: string, label: string, issues: IssueCollector): string | null {
  try {
    const metadata = statSync(path);
    if (!metadata.isFile()) {
      pushUnique(issues.errors, `unable to hash ${label}: path is not a regular file: ${path}`);
      return null;
    }
    return createHash("sha256").update(readFileSync(path)).digest("hex");
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    pushUnique(issues.errors, `unable to hash ${label}: ${errorMessage(error)}`);
    return null;
  }
}

function safeRealpath(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    return resolve(path);
  }
}

function executableKind(path: string): DoctorExecutableCandidate["kind"] {
  if (path.includes(`${sep}pipx${sep}venvs${sep}`) || path.includes("/pipx/venvs/")) {
    return "python";
  }
  let descriptor: number | null = null;
  try {
    descriptor = openSync(path, "r");
    const buffer = Buffer.allocUnsafe(2_048);
    const size = readSync(descriptor, buffer, 0, buffer.length, 0);
    const prefix = buffer.toString("utf8", 0, size);
    if (/python|commons\.cli/iu.test(prefix)) return "python";
    if (/node|commons\.js/iu.test(prefix)) return "node";
  } catch {
    return "unknown";
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
  return "unknown";
}

function executableNames(command: string, platform: NodeJS.Platform, environment: CommonsEnvironment): string[] {
  if (platform !== "win32") return [command];
  const extensions = (environment["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD")
    .split(";")
    .filter(Boolean);
  return [command, ...extensions.map((extension) => `${command}${extension.toLowerCase()}`)];
}

function executableCandidates(
  command: string,
  environment: CommonsEnvironment,
  platform: NodeJS.Platform,
): DoctorExecutableCandidate[] {
  const candidates: DoctorExecutableCandidate[] = [];
  const seen = new Set<string>();
  const names = executableNames(command, platform, environment);
  for (const directory of (environment["PATH"] ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const path = join(directory, name);
      if (!existsSync(path)) continue;
      try {
        if (!statSync(path).isFile()) continue;
        if (platform !== "win32") accessSync(path, constants.X_OK);
      } catch {
        continue;
      }
      const realPath = safeRealpath(path);
      if (seen.has(path)) continue;
      seen.add(path);
      candidates.push({path, real_path: realPath, kind: executableKind(path)});
    }
  }
  return candidates;
}

function runtimeReport(
  command: string,
  environment: CommonsEnvironment,
  platform: NodeJS.Platform,
): DoctorRuntimeReport {
  const candidates = executableCandidates(command, environment, platform);
  return {
    command,
    available: candidates.length > 0,
    path: candidates[0]?.path ?? null,
    paths: candidates.map((candidate) => candidate.path),
  };
}

function tableExists(database: Database.Database, table: string): boolean {
  return Boolean(
    database
      .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
      .pluck()
      .get(table),
  );
}

function metadataVersion(database: Database.Database, key: string): number | null {
  if (!tableExists(database, "schema_meta")) return null;
  const value = database
    .prepare("SELECT value FROM schema_meta WHERE key = ?")
    .pluck()
    .get(key);
  if (value === undefined) return null;
  const version = Number(value);
  if (!Number.isSafeInteger(version) || version < 1) {
    throw new CommonsError(`invalid ${key}: ${String(value)}`, {
      code: "invalid_schema_version",
    });
  }
  return version;
}

function databaseVersions(database: Database.Database): DatabaseVersions {
  return {
    schema: metadataVersion(database, "schema_version"),
    extension: metadataVersion(database, "typescript_schema_version"),
  };
}

function tableColumns(database: Database.Database, table: string): string[] {
  return (
    database.prepare(`PRAGMA table_info(${JSON.stringify(table)})`).all() as Array<{name: string}>
  ).map((column) => column.name);
}

function columnsMatch(actual: readonly string[], expected: readonly string[]): boolean {
  return (
    actual.length === expected.length &&
    actual.every((column, index) => column === expected[index])
  );
}

function verifySchemaColumns(
  database: Database.Database,
  schema: Readonly<Record<string, readonly string[]>>,
  required: boolean,
  issues: IssueCollector,
): boolean {
  let compatible = true;
  for (const [table, expected] of Object.entries(schema)) {
    if (!tableExists(database, table)) {
      if (required) {
        issues.errors.push(`Commons database is missing required table: ${table}`);
        compatible = false;
      }
      continue;
    }
    const actual = tableColumns(database, table);
    if (!columnsMatch(actual, expected)) {
      issues.errors.push(`Commons database table has incompatible columns: ${table}`);
      compatible = false;
    }
  }
  return compatible;
}

function databaseCounts(database: Database.Database): DoctorCounts {
  const count = (table: string, where = ""): number => {
    if (!tableExists(database, table)) return 0;
    return Number(database.prepare(`SELECT COUNT(*) FROM ${table}${where}`).pluck().get() ?? 0);
  };
  return {
    agents: count("agents"),
    tasks: count("tasks"),
    active_leases: count("leases", " WHERE state = 'active' AND expires_at > unixepoch()"),
    unread_messages: count("messages", " WHERE acked_at IS NULL"),
  };
}

function inspectDatabase(
  path: string,
  required: boolean,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): {report: DoctorDatabaseReport; counts: DoctorCounts} {
  const inspection = checkPrivatePath(path, "local database", platform, issues);
  const emptyCounts = {agents: 0, tasks: 0, active_leases: 0, unread_messages: 0};
  if (!inspection.exists) {
    if (required) {
      issues.errors.push("local database is missing; run commons doctor --fix");
    }
    return {
      report: {
        path,
        exists: false,
        compatible: null,
        schema_version: null,
        supported_schema_version: LOCAL_SCHEMA_VERSION,
        typescript_schema_version: null,
        supported_typescript_schema_version: LOCAL_EXTENSION_SCHEMA_VERSION,
        migration_required: false,
        integrity_check: null,
        permissions: inspection,
      },
      counts: emptyCounts,
    };
  }

  let database: Database.Database | null = null;
  try {
    database = new Database(path, {readonly: true, fileMustExist: true, timeout: 2_000});
    const versions = databaseVersions(database);
    let compatible = true;
    if (versions.schema === null) {
      issues.errors.push("Commons database has no schema_version");
      compatible = false;
    } else if (versions.schema > LOCAL_SCHEMA_VERSION) {
      issues.errors.push(
        `Commons database schema ${String(versions.schema)} is newer than supported schema ${String(LOCAL_SCHEMA_VERSION)}`,
      );
      compatible = false;
    }
    if (
      versions.extension !== null &&
      versions.extension > LOCAL_EXTENSION_SCHEMA_VERSION
    ) {
      issues.errors.push(
        `TypeScript extension schema ${String(versions.extension)} is newer than supported schema ${String(LOCAL_EXTENSION_SCHEMA_VERSION)}`,
      );
      compatible = false;
    }
    const migrationRequired =
      (versions.schema !== null && versions.schema < LOCAL_SCHEMA_VERSION) ||
      versions.extension === null ||
      versions.extension < LOCAL_EXTENSION_SCHEMA_VERSION;
    if (migrationRequired) {
      issues.warnings.push(
        "local database requires a TypeScript migration; back it up before running commons doctor --fix",
      );
    }
    compatible =
      verifySchemaColumns(database, LOCAL_SCHEMA_COLUMNS, true, issues) && compatible;
    compatible =
      verifySchemaColumns(
        database,
        LOCAL_EXTENSION_SCHEMA_COLUMNS,
        versions.extension !== null,
        issues,
      ) && compatible;
    const integrity = String(database.pragma("integrity_check", {simple: true}));
    if (integrity !== "ok") {
      issues.errors.push(`Commons database integrity check failed: ${integrity}`);
      compatible = false;
    }
    return {
      report: {
        path,
        exists: true,
        compatible,
        schema_version: versions.schema,
        supported_schema_version: LOCAL_SCHEMA_VERSION,
        typescript_schema_version: versions.extension,
        supported_typescript_schema_version: LOCAL_EXTENSION_SCHEMA_VERSION,
        migration_required: migrationRequired,
        integrity_check: integrity,
        permissions: inspection,
      },
      counts: databaseCounts(database),
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    issues.errors.push(`unable to inspect local database: ${message}`);
    return {
      report: {
        path,
        exists: true,
        compatible: false,
        schema_version: null,
        supported_schema_version: LOCAL_SCHEMA_VERSION,
        typescript_schema_version: null,
        supported_typescript_schema_version: LOCAL_EXTENSION_SCHEMA_VERSION,
        migration_required: false,
        integrity_check: null,
        permissions: inspection,
        error: message,
      },
      counts: emptyCounts,
    };
  } finally {
    database?.close();
  }
}

function relaySchemaDifferences(database: Database.Database): string[] {
  const differences: string[] = [];
  for (const [table, expected] of Object.entries(RELAY_SCHEMA_COLUMNS)) {
    if (!tableExists(database, table)) {
      differences.push(`missing table ${table}`);
      continue;
    }
    if (!columnsMatch(tableColumns(database, table), expected)) {
      differences.push(`incompatible columns in ${table}`);
    }
  }
  if (tableExists(database, "relay_meta")) {
    const markers = new Set(
      database.prepare("SELECT key FROM relay_meta").pluck().all() as string[],
    );
    for (const marker of RELAY_MIGRATION_MARKERS) {
      if (!markers.has(marker)) differences.push(`missing migration marker ${marker}`);
    }
  }
  return differences;
}

function inspectRelayDatabase(
  path: string,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): DoctorRelayDatabaseReport {
  const inspection = checkPrivatePath(path, "Relay database", platform, issues);
  if (!inspection.exists) {
    return {
      path,
      exists: false,
      compatible: null,
      migration_model: "idempotent-shape",
      migration_required: false,
      differences: [],
      integrity_check: null,
      permissions: inspection,
    };
  }
  let database: Database.Database | null = null;
  try {
    database = new Database(path, {readonly: true, fileMustExist: true, timeout: 2_000});
    const integrity = String(database.pragma("integrity_check", {simple: true}));
    const differences = relaySchemaDifferences(database);
    if (integrity !== "ok") {
      pushUnique(issues.errors, `Relay database integrity check failed: ${integrity}`);
    }
    if (differences.length > 0) {
      pushUnique(
        issues.warnings,
        "Relay database requires an idempotent shape migration before starting the TypeScript Relay",
      );
    }
    return {
      path,
      exists: true,
      compatible: integrity === "ok" && differences.length === 0,
      migration_model: "idempotent-shape",
      migration_required: differences.length > 0,
      differences,
      integrity_check: integrity,
      permissions: inspection,
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    pushUnique(issues.errors, `unable to inspect Relay database: ${message}`);
    return {
      path,
      exists: true,
      compatible: false,
      migration_model: "idempotent-shape",
      migration_required: false,
      differences: [],
      integrity_check: null,
      permissions: inspection,
      error: message,
    };
  } finally {
    database?.close();
  }
}

function boardReport(
  path: string,
  required: boolean,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): DoctorBoardReport {
  const root = checkPrivatePath(path, "filesystem Board", platform, issues);
  const subdirs = Object.fromEntries(
    BOARD_SUBDIRECTORIES.map((name) => [name, inspectPath(join(path, name), platform).kind === "directory"]),
  );
  if (required && !root.exists) {
    issues.errors.push("filesystem Board is missing; run commons doctor --fix");
  }
  const missing = Object.entries(subdirs)
    .filter(([, present]) => !present)
    .map(([name]) => name);
  if (required && missing.length > 0) {
    issues.errors.push(`missing Board directories: ${missing.join(", ")}`);
  }
  return {
    path,
    exists: root.kind === "directory",
    required,
    subdirs,
    status_file_exists: existsSync(join(path, "status.json")),
    permissions: root,
  };
}

function userHome(options: DoctorOptions, environment: CommonsEnvironment): string {
  return resolve(
    options.userHome ?? environment["HOME"] ?? environment["USERPROFILE"] ?? homedir(),
  );
}

function skillLocation(
  path: string,
  label: string,
  expectedHash: string | null,
  issues: IssueCollector,
): DoctorSkillLocation {
  const skillFile = join(path, "SKILL.md");
  const hash = sha256(skillFile, label, issues);
  return {
    path,
    installed: hash !== null,
    sha256: hash,
    up_to_date: Boolean(hash && expectedHash && hash === expectedHash),
  };
}

function skillRuntimeReport(
  runtime: "codex" | "claude" | "cline",
  userPath: string,
  projectPath: string,
  alternatives: readonly string[],
  expectedHash: string | null,
  issues: IssueCollector,
): DoctorSkillRuntimeReport {
  const user = skillLocation(userPath, `${runtime} user Commons Skill`, expectedHash, issues);
  const project = skillLocation(
    projectPath,
    `${runtime} project Commons Skill`,
    expectedHash,
    issues,
  );
  const alternativeReports = alternatives.map((path) =>
    skillLocation(path, `${runtime} alternate Commons Skill`, expectedHash, issues),
  );
  const installedAlternatives = alternativeReports.filter((report) => report.installed);
  if (installedAlternatives.length > 0) {
    issues.warnings.push(
      `${runtime} Commons Skill also exists at a legacy or competing path: ${installedAlternatives.map((report) => report.path).join(", ")}`,
    );
  }
  for (const [scope, report] of [["user", user], ["project", project]] as const) {
    if (report.installed && expectedHash && !report.up_to_date) {
      issues.warnings.push(
        `${runtime} ${scope} Commons Skill is outdated; run commons install-skill --target ${runtime} --scope ${scope}`,
      );
    }
  }
  return {
    user_path: userPath,
    project_path: projectPath,
    user_installed: user.installed,
    project_installed: project.installed,
    user_sha256: user.sha256,
    project_sha256: project.sha256,
    expected_sha256: expectedHash,
    user_up_to_date: user.up_to_date,
    project_up_to_date: project.up_to_date,
    alternatives: alternativeReports,
    duplicates: installedAlternatives.map((report) => report.path),
  };
}

function clineRuleReport(
  source: string,
  roots: SkillLayoutRoots,
  cline: DoctorSkillRuntimeReport,
  issues: IssueCollector,
): DoctorClineRuleReport {
  const sourceFile = join(source, "cline-rule.md");
  const expectedHash = sha256(sourceFile, "canonical Cline bootstrap rule", issues);
  if (expectedHash === null) {
    issues.warnings.push(`canonical Cline bootstrap rule is missing from this package: ${sourceFile}`);
  }
  const userPath = clineBootstrapRulePath("user", roots);
  const projectPath = clineBootstrapRulePath("project", roots);
  const userHash = sha256(userPath, "Cline user Commons bootstrap rule", issues);
  const projectHash = sha256(projectPath, "Cline project Commons bootstrap rule", issues);
  const userUpToDate = Boolean(userHash && expectedHash && userHash === expectedHash);
  const projectUpToDate = Boolean(projectHash && expectedHash && projectHash === expectedHash);
  if (cline.user_installed && userHash === null) {
    issues.warnings.push(
      "Cline user Commons bootstrap rule is missing; run commons install-skill --target cline --scope user",
    );
  }
  if (cline.project_installed && projectHash === null) {
    issues.warnings.push(
      "Cline project Commons bootstrap rule is missing; run commons install-skill --target cline --scope project",
    );
  }
  if (userHash !== null && expectedHash && !userUpToDate) {
    issues.warnings.push(
      "Cline user Commons bootstrap rule is outdated; run commons install-skill --target cline --scope user",
    );
  }
  if (projectHash !== null && expectedHash && !projectUpToDate) {
    issues.warnings.push(
      "Cline project Commons bootstrap rule is outdated; run commons install-skill --target cline --scope project",
    );
  }
  return {
    source: expectedHash === null ? null : sourceFile,
    source_sha256: expectedHash,
    user_path: userPath,
    project_path: projectPath,
    user_installed: userHash !== null,
    project_installed: projectHash !== null,
    user_sha256: userHash,
    project_sha256: projectHash,
    user_up_to_date: userUpToDate,
    project_up_to_date: projectUpToDate,
  };
}

function skillReport(
  options: DoctorOptions,
  workspace: string,
  environment: CommonsEnvironment,
  issues: IssueCollector,
): DoctorSkillsReport {
  const home = userHome(options, environment);
  const source = options.skillSource ?? fileURLToPath(new URL("../../skill", import.meta.url));
  const sourceFile = join(source, "SKILL.md");
  const expectedHash = sha256(sourceFile, "canonical Commons Skill", issues);
  if (expectedHash === null) {
    issues.warnings.push(`canonical Commons Skill is missing from this package: ${sourceFile}`);
  }
  const roots = {home, project: workspace};
  const codexUser = skillInstallationLayout("codex", "user", roots);
  const codexProject = skillInstallationLayout("codex", "project", roots);
  const codex = skillRuntimeReport(
    "codex",
    codexUser.canonical,
    codexProject.canonical,
    [...codexUser.alternatives, ...codexProject.alternatives].map((item) => item.path),
    expectedHash,
    issues,
  );
  const claudeUser = skillInstallationLayout("claude", "user", roots);
  const claudeProject = skillInstallationLayout("claude", "project", roots);
  const claude = skillRuntimeReport(
    "claude",
    claudeUser.canonical,
    claudeProject.canonical,
    [...claudeUser.alternatives, ...claudeProject.alternatives].map((item) => item.path),
    expectedHash,
    issues,
  );
  const clineUser = skillInstallationLayout("cline", "user", roots);
  const clineProject = skillInstallationLayout("cline", "project", roots);
  const cline = skillRuntimeReport(
    "cline",
    clineUser.canonical,
    clineProject.canonical,
    [...clineUser.alternatives, ...clineProject.alternatives].map((item) => item.path),
    expectedHash,
    issues,
  );
  const clineRule = clineRuleReport(source, roots, cline, issues);
  const duplicates = [
    ...codex.duplicates,
    ...claude.duplicates,
    ...cline.duplicates,
  ];
  return {
    source: expectedHash === null ? null : source,
    source_sha256: expectedHash,
    codex,
    claude,
    cline,
    cline_rule: clineRule,
    duplicates: [...new Set(duplicates)],
  };
}

function cliReport(
  options: DoctorOptions,
  environment: CommonsEnvironment,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): DoctorCliReport {
  const currentPath = options.currentExecutable
    ? resolve(options.currentExecutable)
    : process.argv[1]
      ? resolve(process.argv[1])
      : null;
  const currentRealpath = currentPath ? safeRealpath(currentPath) : null;
  const candidates = executableCandidates("commons", environment, platform);
  const resolvedCandidate = candidates[0] ?? null;
  const shadowed = Boolean(
    currentRealpath && resolvedCandidate && resolvedCandidate.real_path !== currentRealpath,
  );
  const legacyPythonPaths = candidates
    .filter((candidate) => candidate.kind === "python")
    .map((candidate) => candidate.path);
  if (!resolvedCandidate) {
    issues.warnings.push("commons executable is not available in PATH");
  }
  if (candidates.length > 1) {
    issues.warnings.push(
      `multiple Commons executables are available in PATH: ${candidates.map((candidate) => candidate.path).join(", ")}`,
    );
  }
  if (shadowed && resolvedCandidate?.kind === "python") {
    issues.warnings.push(
      `legacy Python Commons executable shadows the npm CLI: ${resolvedCandidate.path}`,
    );
  } else if (shadowed && resolvedCandidate) {
    issues.warnings.push(`another Commons executable shadows the current CLI: ${resolvedCandidate.path}`);
  }
  const shimPath = join(options.paths.bin, "commons");
  const shimExists = existsSync(shimPath);
  return {
    current_path: currentPath,
    current_real_path: currentRealpath,
    path: resolvedCandidate?.path ?? null,
    resolved_path: resolvedCandidate?.path ?? null,
    available_in_path: resolvedCandidate !== null,
    shim_path: shimPath,
    shim_exists: shimExists,
    recommended: shadowed
      ? currentPath
      : resolvedCandidate?.path ?? (shimExists ? shimPath : currentPath),
    shadowed,
    path_candidates: candidates,
    legacy_python_paths: legacyPythonPaths,
    migration_required: shadowed && resolvedCandidate?.kind === "python",
  };
}

function expandUserPath(path: string, home: string): string {
  if (path === "~") return home;
  if (path.startsWith("~/")) return join(home, path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

function credentialCheck(
  remote: RemoteDefinition,
  environment: CommonsEnvironment,
  home: string,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): CredentialCheck {
  const tokenEnvironment = remote.token_env || "COMMONS_RELAY_TOKEN";
  const environmentAvailable = (environment[tokenEnvironment] ?? "").trim().length > 0;
  let invalid = false;
  let fileAvailable = false;
  let fileSource: string | null = null;
  if (remote.token_file) {
    const path = expandUserPath(remote.token_file, home);
    fileSource = `file:${path}`;
    const inspection = inspectPath(path, platform);
    if (!inspection.exists) {
      const message = `relay token file cannot be read: ${path}`;
      if (environmentAvailable) pushUnique(issues.warnings, message);
      else {
        pushUnique(issues.errors, message);
        invalid = true;
      }
    } else {
      if (inspection.private === false) {
        pushUnique(issues.errors, `relay token file permissions are too broad: ${path}`);
        invalid = true;
      }
      try {
        if (statSync(path).size > 65_536) {
          pushUnique(issues.errors, `relay token file is unexpectedly large: ${path}`);
          invalid = true;
        } else {
          fileAvailable = readFileSync(path, "utf8").trim().length > 0;
        }
      } catch (error: unknown) {
        pushUnique(
          issues.errors,
          `relay token file cannot be read: ${path}: ${errorMessage(error)}`,
        );
        invalid = true;
      }
    }
  }
  if (environmentAvailable) {
    return {available: true, source: `environment:${tokenEnvironment}`, invalid};
  }
  if (fileAvailable && !invalid) {
    return {available: true, source: fileSource, invalid: false};
  }
  pushUnique(
    issues.errors,
    `relay token is not available; set ${tokenEnvironment} or configure a private token file`,
  );
  return {available: false, source: fileSource, invalid: true};
}

function configuredTokenFile(
  configuredPath: string | undefined,
  kind: "console" | "relay",
  home: string,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): DoctorPathInspection | null {
  if (!configuredPath) return null;
  const path = expandUserPath(configuredPath, home);
  const inspection = inspectPath(path, platform);
  if (inspection.error) {
    pushUnique(issues.errors, `${kind} token file cannot be inspected: ${path}: ${inspection.error}`);
  }
  if (inspection.exists && inspection.private === false) {
    pushUnique(issues.errors, `${kind} token file permissions are too broad: ${path}`);
  }
  if (inspection.exists && inspection.readable === false) {
    pushUnique(issues.errors, `${kind} token file cannot be read: ${path}`);
  }
  return inspection;
}

function sanitizedUrl(value: string | undefined): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.toString().replace(/\/$/u, "");
  } catch {
    return null;
  }
}

function remoteReport(
  options: DoctorOptions,
  scope: DoctorScope,
  environment: CommonsEnvironment,
  platform: NodeJS.Platform,
  issues: IssueCollector,
): {
  report: DoctorRemotesReport;
  selected: {name: string; project: string; credentials: CredentialCheck} | null;
} {
  let configuration;
  try {
    configuration = options.remotes.load();
  } catch (error: unknown) {
    issues.errors.push(errorMessage(error));
    return {
      report: {
        path: options.paths.remotes,
        configured: 0,
        selected: scope.mode === "remote" ? scope.remote : null,
        selected_project: scope.mode === "remote" ? scope.project : null,
        credential_available: false,
        entries: [],
      },
      selected: null,
    };
  }
  const home = userHome(options, environment);
  const entries = Object.entries(configuration.remotes).map(([name, remote]) => {
    const relayTokenFile = configuredTokenFile(
      remote.token_file,
      "relay",
      home,
      platform,
      issues,
    );
    const consoleTokenFile = configuredTokenFile(
      remote.console_token_file,
      "console",
      home,
      platform,
      issues,
    );
    return {
      name,
      url: sanitizedUrl(remote.url),
      project: remote.project ?? null,
      token_env: remote.token_env || "COMMONS_RELAY_TOKEN",
      token_file_configured: Boolean(remote.token_file),
      token_file_permissions: relayTokenFile,
      console_token_configured: Boolean(remote.console_token_env || remote.console_token_file),
      console_token_file_permissions: consoleTokenFile,
    };
  });
  if (scope.mode !== "remote") {
    return {
      report: {
        path: options.paths.remotes,
        configured: entries.length,
        selected: null,
        selected_project: null,
        credential_available: null,
        entries,
      },
      selected: null,
    };
  }
  const remote = configuration.remotes[scope.remote ?? ""];
  if (!scope.remote || !scope.project || !remote) {
    issues.errors.push(
      !scope.remote || !scope.project
        ? "remote scope is missing Relay or project configuration"
        : `unknown remote: ${scope.remote}`,
    );
    return {
      report: {
        path: options.paths.remotes,
        configured: entries.length,
        selected: scope.remote,
        selected_project: scope.project,
        credential_available: false,
        entries,
      },
      selected: null,
    };
  }
  const credentials = credentialCheck(
    remote,
    environment,
    home,
    platform,
    issues,
  );
  return {
    report: {
      path: options.paths.remotes,
      configured: entries.length,
      selected: scope.remote,
      selected_project: scope.project,
      credential_available: credentials.available,
      credential_source: credentials.source,
      entries,
    },
    selected: {name: scope.remote, project: scope.project, credentials},
  };
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

async function connectivityReport(
  options: DoctorOptions,
  scope: DoctorScope,
  selected: {name: string; project: string; credentials: CredentialCheck} | null,
  issues: IssueCollector,
): Promise<DoctorConnectivityReport> {
  if (scope.mode === "unknown") return {attempted: false, reason: "scope_unknown"};
  if (scope.mode === "disabled") return {attempted: false, reason: "scope_disabled"};
  if (scope.mode === "invalid") return {attempted: false, reason: "scope_invalid"};
  if (scope.mode === "local") return {attempted: false, reason: "local_scope"};
  if (!selected || selected.credentials.invalid || !selected.credentials.available) {
    return {attempted: false, reason: "credentials_invalid"};
  }
  if (!options.checkRemote) return {attempted: false, reason: "connectivity_unavailable"};
  try {
    const status = await options.checkRemote(selected.name, selected.project);
    const health = record(status.health);
    const authenticated = record(status.authenticated);
    const ok = status.ok === true && authenticated["ok"] !== false && health["ok"] !== false;
    if (!ok) issues.errors.push(`Relay connectivity check failed for ${selected.name}`);
    return {
      attempted: true,
      ok,
      remote: selected.name,
      project: selected.project,
      url: sanitizedUrl(status.url),
      service: authenticated["service"] ?? health["service"] ?? null,
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    issues.errors.push(`Relay connectivity check failed for ${selected.name}: ${message}`);
    return {
      attempted: true,
      ok: false,
      remote: selected.name,
      project: selected.project,
      error: message,
    };
  }
}

async function daemonReport(
  options: DoctorOptions,
  scope: DoctorScope,
  issues: IssueCollector,
): Promise<DoctorDaemonReport> {
  let subscriptionTargets = 0;
  if (existsSync(options.paths.remoteSubscriptionDatabase)) {
    let database: Database.Database | null = null;
    try {
      database = new Database(options.paths.remoteSubscriptionDatabase, {
        readonly: true,
        fileMustExist: true,
        timeout: 2_000,
      });
      const row = database
        .prepare("SELECT COUNT(*) AS count FROM subscription_targets WHERE enabled = 1")
        .get() as {count?: unknown} | undefined;
      if (!Number.isSafeInteger(row?.count) || Number(row?.count) < 0) {
        throw new Error("remote subscription target count is invalid");
      }
      subscriptionTargets = Number(row?.count);
    } catch (error: unknown) {
      const message = errorMessage(error);
      issues.errors.push(`unable to inspect durable remote subscriptions: ${message}`);
      return {
        required: scope.mode === "remote",
        checked: false,
        subscription_targets: 0,
        error: message,
      };
    } finally {
      database?.close();
    }
  }
  const required = scope.mode === "remote" && subscriptionTargets > 0;
  if (!required && !existsSync(options.paths.daemonPid)) {
    return {required, checked: false, subscription_targets: subscriptionTargets};
  }
  if (!options.checkDaemon) {
    if (required) {
      issues.errors.push(
        "durable remote subscriptions require a healthy Commons daemon, but daemon diagnostics are unavailable",
      );
    }
    return {required, checked: false, subscription_targets: subscriptionTargets};
  }
  try {
    const status = await options.checkDaemon();
    const daemonHealthy = status.pid_alive && status.http_healthy;
    if (required && !daemonHealthy) {
      issues.errors.push(
        "durable remote subscriptions require a healthy Commons daemon; start or restart commonsd",
      );
    } else if (required && (!status.subscriptions_capable || !status.subscriptions_ready)) {
      issues.errors.push(
        `durable remote subscriptions are not ready${
          status.subscription_error_code === null
            ? ""
            : `: ${status.subscription_error_code}`
        }`,
      );
    } else if (
      required &&
      status.subscription_configured !== null &&
      status.subscription_configured !== subscriptionTargets
    ) {
      issues.errors.push(
        `Commons daemon supervises ${String(status.subscription_configured)} of ` +
          `${String(subscriptionTargets)} configured durable subscriptions`,
      );
    } else if (!required && !daemonHealthy) {
      issues.warnings.push("optional Commons daemon is not healthy");
    }
    return {
      required,
      checked: true,
      subscription_targets: subscriptionTargets,
      ...status,
    };
  } catch (error: unknown) {
    const message = errorMessage(error);
    if (required) issues.errors.push(`unable to inspect required Commons daemon: ${message}`);
    else issues.warnings.push(`unable to inspect optional Commons daemon: ${message}`);
    return {required, checked: true, subscription_targets: subscriptionTargets, error: message};
  }
}

function resolvedScope(options: DoctorOptions, issues: IssueCollector): DoctorScope {
  try {
    return options.scope.resolve(options.workspace);
  } catch (error: unknown) {
    const message = errorMessage(error);
    issues.errors.push(`unable to resolve Commons scope: ${message}`);
    return {mode: "invalid", workspace: resolve(options.workspace), error: message};
  }
}

function userReport(options: DoctorOptions, issues: IssueCollector): DoctorUserReport {
  try {
    const profile = options.identity.load();
    if (!profile.configured) {
      issues.warnings.push(
        'Commons user identity is not configured; run commons user set --name "<name>"',
      );
    }
    return profile;
  } catch (error: unknown) {
    const message = errorMessage(error);
    issues.errors.push(message);
    return {
      configured: false,
      name: null,
      slug: null,
      error: message,
      config: options.paths.user,
    };
  }
}

function runtimeAdapters(
  options: DoctorOptions,
  environment: CommonsEnvironment,
  issues: IssueCollector,
): DoctorRuntimeAdaptersReport {
  const hint = inspectRuntimeAdapterHint(environment);
  if (hint.provided && !hint.valid) {
    issues.warnings.push(
      "COMMONS_AGENT_RUNTIME is not a supported adapter identity; automatic registration will use custom",
    );
  }
  const adapter = (runtime: string): DoctorRuntimeAdapterReport => {
    const selected = hint.runtime === runtime;
    return {
      configured: false,
      installed: false,
      identity_hint: selected,
      identity_status: selected
        ? "available"
        : hint.provided && !hint.valid
          ? "invalid"
          : "not_provided",
      identity_source: selected ? hint.source : null,
      runtime,
      status: "not_implemented",
      enforcement: "skill-only",
      execution_status: "not_configured",
      trust_status: "not_applicable",
      hook_scope: null,
      hook_path: null,
      up_to_date: false,
      requires_trust: false,
      disabled_by: [],
    };
  };
  const home = resolve(
    options.userHome ?? environment["HOME"] ?? environment["USERPROFILE"] ?? homedir(),
  );
  const entrypoint = options.currentExecutable
    ?? fileURLToPath(new URL("../cli/commons.js", import.meta.url));
  const commands = createCodexRuntimeHookCommands(
    options.nodeExecutable ?? process.execPath,
    entrypoint,
  );
  const claudeCommand = createClaudeRuntimeHookCommand(
    options.nodeExecutable ?? process.execPath,
    entrypoint,
  );
  const clineCommand = createClineRuntimeHookCommand(
    options.nodeExecutable ?? process.execPath,
    entrypoint,
  );
  let codex = adapter("codex");
  try {
    const user = inspectCodexRuntimeHooks({
      home,
      project: options.workspace,
      scope: "user",
      ...commands,
    });
    const project = inspectCodexRuntimeHooks({
      home,
      project: options.workspace,
      scope: "project",
      ...commands,
    });
    const selected = user.configured ? user : project.configured ? project : null;
    if (user.configured && project.configured) {
      issues.warnings.push(
        "Commons Codex runtime hooks are installed at both user and project scope",
      );
    }
    if (selected?.configured && !selected.up_to_date) {
      issues.warnings.push(
        `Commons Codex runtime hooks are stale at ${selected.path}; run commons runtime install --target codex --scope ${selected.scope}`,
      );
    }
    if (selected?.configured) {
      issues.warnings.push(
        `Commons Codex hooks are configured at ${selected.path}, but Codex trust, enablement, and execution are not verifiable from hooks.json; review /hooks in Codex`,
      );
    }
    codex = {
      ...codex,
      configured: selected !== null,
      installed: selected !== null,
      status: "available",
      enforcement: selected === null ? "skill-only" : "configured-lifecycle-hooks",
      execution_status: selected === null ? "not_configured" : "configured_unverified",
      trust_status: selected === null ? "not_applicable" : "required_unverified",
      hook_scope: selected?.scope ?? null,
      hook_path: selected?.path ?? null,
      up_to_date: selected?.up_to_date ?? false,
      requires_trust: selected !== null,
    };
  } catch (error: unknown) {
    issues.warnings.push(`unable to inspect Codex runtime hooks: ${errorMessage(error)}`);
    codex = {...codex, status: "available"};
  }
  let claude = adapter("claude-code");
  try {
    const config = resolve(environment["CLAUDE_CONFIG_DIR"] ?? join(home, ".claude"));
    const user = inspectClaudeRuntimeHooks({
      config,
      project: options.workspace,
      scope: "user",
      ...claudeCommand,
    });
    const project = inspectClaudeRuntimeHooks({
      config,
      project: options.workspace,
      scope: "project",
      ...claudeCommand,
    });
    const disablement = inspectClaudeRuntimeHookDisablement({
      config,
      project: options.workspace,
    });
    const selected = user.configured ? user : project.configured ? project : null;
    if (user.configured && project.configured) {
      issues.warnings.push(
        "Commons Claude Code runtime hooks are installed at both user and project scope",
      );
    }
    if (selected?.configured && !selected.up_to_date) {
      issues.warnings.push(
        `Commons Claude Code runtime hooks are stale at ${selected.path}; run commons runtime install --target claude-code --scope ${selected.scope}`,
      );
    }
    if (selected?.configured && disablement.disabled) {
      issues.warnings.push(
        `Commons Claude Code hooks are configured at ${selected.path}, but disableAllHooks is true in ${disablement.paths.join(", ")}; enable hooks in Claude Code before relying on automatic coordination`,
      );
    } else if (selected?.configured) {
      issues.warnings.push(
        `Commons Claude Code hooks are configured at ${selected.path}, but execution is not verifiable from settings.json; review /hooks in Claude Code`,
      );
    }
    const requiresTrust = selected?.scope === "project";
    claude = {
      ...claude,
      configured: selected !== null,
      installed: selected !== null,
      status: "available",
      enforcement: selected === null ? "skill-only" : "configured-lifecycle-hooks",
      execution_status: selected === null
        ? "not_configured"
        : disablement.disabled
          ? "configured_disabled"
          : "configured_unverified",
      trust_status: requiresTrust ? "required_unverified" : "not_applicable",
      hook_scope: selected?.scope ?? null,
      hook_path: selected?.path ?? null,
      up_to_date: selected?.up_to_date ?? false,
      requires_trust: requiresTrust,
      disabled_by: disablement.paths,
    };
  } catch (error: unknown) {
    issues.warnings.push(`unable to inspect Claude Code runtime hooks: ${errorMessage(error)}`);
    claude = {...claude, status: "available"};
  }
  let cline = adapter("cline");
  try {
    const clineDirectory = resolve(environment["CLINE_DIR"] ?? join(home, ".cline"));
    const user = inspectClineRuntimeHooks({
      cline: clineDirectory,
      project: options.workspace,
      scope: "user",
      ...clineCommand,
    });
    const project = inspectClineRuntimeHooks({
      cline: clineDirectory,
      project: options.workspace,
      scope: "project",
      ...clineCommand,
    });
    const selected = user.configured ? user : project.configured ? project : null;
    if (user.configured && project.configured) {
      issues.warnings.push(
        "Commons Cline runtime hooks are installed at both user and project scope",
      );
    }
    for (const inspected of [user, project]) {
      if (inspected.configured && !inspected.up_to_date) {
        issues.warnings.push(
          `Commons Cline runtime hooks are stale at ${inspected.path}; run commons runtime install --target cline --scope ${inspected.scope}`,
        );
      }
    }
    const conflicts = [...new Set([
      ...user.conflicting_paths,
      ...project.conflicting_paths,
    ])];
    if (conflicts.length > 0) {
      issues.warnings.push(
        `Commons Cline hook filenames conflict with another integration: ${conflicts.join(", ")}`,
      );
    }
    if (selected?.configured) {
      issues.warnings.push(
        `Commons Cline hooks are configured at ${selected.path}, but Cline continues when a hook process cannot start, times out, or returns invalid JSON; verify a real protected tool denial before relying on enforcement`,
      );
    }
    const requiresTrust = selected?.scope === "project";
    cline = {
      ...cline,
      configured: selected !== null,
      installed: selected !== null,
      status: "available",
      enforcement: selected === null ? "skill-only" : "configured-lifecycle-hooks",
      execution_status: selected === null ? "not_configured" : "configured_unverified",
      trust_status: requiresTrust ? "required_unverified" : "not_applicable",
      hook_scope: selected?.scope ?? null,
      hook_path: selected?.path ?? null,
      up_to_date: selected?.up_to_date ?? false,
      requires_trust: requiresTrust,
    };
  } catch (error: unknown) {
    issues.warnings.push(`unable to inspect Cline runtime hooks: ${errorMessage(error)}`);
    cline = {...cline, status: "available"};
  }
  return {
    codex,
    claude,
    cline,
  };
}

export async function diagnoseCommons(options: DoctorOptions): Promise<DoctorReport> {
  const environment = options.environment ?? process.env;
  const platform = options.platform ?? process.platform;
  const issues: IssueCollector = {errors: [], warnings: []};
  const scope = resolvedScope(options, issues);
  const user = userReport(options, issues);
  const nodeVersion = options.nodeVersion ?? process.versions.node;
  const nodeMajor = Number(nodeVersion.split(".")[0]);
  const nodeSupported = nodeMajor === 24;
  if (!nodeSupported) {
    issues.errors.push(`Node ${nodeVersion} is unsupported; agent-commons requires Node 24.x`);
  }
  const pathChecks = {
    home: checkPrivatePath(options.paths.home, "Commons home", platform, issues),
    state: checkPrivatePath(options.paths.state, "Commons state", platform, issues),
    artifacts: checkPrivatePath(options.paths.artifacts, "Commons artifacts", platform, issues),
    runtime_tests: checkPrivatePath(
      options.paths.runtimeTests,
      "Commons runtime tests",
      platform,
      issues,
    ),
    relay: checkPrivatePath(options.paths.relay, "Commons Relay state", platform, issues),
    logs: checkPrivatePath(options.paths.logs, "Commons logs", platform, issues),
    bin: checkPrivatePath(options.paths.bin, "Commons bin", platform, issues),
    config: checkPrivatePath(options.paths.config, "Commons config", platform, issues),
    remotes: checkPrivatePath(options.paths.remotes, "Commons remotes config", platform, issues),
    user: checkPrivatePath(options.paths.user, "Commons user config", platform, issues),
    cursors: checkPrivatePath(options.paths.eventCursors, "Commons event cursors", platform, issues),
    relay_database: inspectPath(options.paths.relayDatabase, platform),
    remote_subscriptions: checkPrivatePath(
      options.paths.remoteSubscriptionDatabase,
      "Commons remote subscription database",
      platform,
      issues,
    ),
    daemon_pid: checkPrivatePath(options.paths.daemonPid, "Commons daemon PID", platform, issues),
    daemon_token: checkPrivatePath(
      options.paths.daemonToken,
      "Commons daemon control token",
      platform,
      issues,
    ),
  };
  const localRequired = scope.mode === "local";
  const database = inspectDatabase(options.paths.localDatabase, localRequired, platform, issues);
  const relayDatabase = inspectRelayDatabase(options.paths.relayDatabase, platform, issues);
  const board = boardReport(options.paths.board, localRequired, platform, issues);
  const remote = remoteReport(options, scope, environment, platform, issues);
  const runtimes = {
    codex: runtimeReport("codex", environment, platform),
    claude: runtimeReport("claude", environment, platform),
    cline: runtimeReport("cline", environment, platform),
  };
  for (const [runtime, report] of Object.entries(runtimes)) {
    if (report["available"] !== true) {
      issues.warnings.push(`${runtime} runtime not found in PATH; runtime smoke tests will be skipped`);
    }
  }
  const report: DoctorReport = {
    ok: false,
    mode: "filesystem-first",
    mcp_required: false,
    package: {
      name: "agent-commons",
      version: options.version,
      node: {
        version: nodeVersion,
        executable: options.nodeExecutable ?? process.execPath,
        supported: nodeSupported,
        required: ">=24 <25",
      },
    },
    scope,
    user,
    config: options.paths.config,
    paths: pathChecks,
    db: database.report,
    relay_db: relayDatabase,
    board,
    daemon: await daemonReport(options, scope, issues),
    cli: cliReport(options, environment, platform, issues),
    remotes: remote.report,
    skills: skillReport(options, scope.workspace, environment, issues),
    runtimes,
    runtime_adapters: runtimeAdapters(options, environment, issues),
    connectivity: await connectivityReport(options, scope, remote.selected, issues),
    counts: database.counts,
    errors: issues.errors,
    warnings: issues.warnings,
    repaired: [...(options.repaired ?? [])],
    backups: {...(options.backups ?? {})},
  };
  report.ok = report.errors.length === 0;
  return report;
}

export function renderDoctorReport(report: DoctorReport): string {
  const terminalSafe = (value: unknown): string =>
    String(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, (character) =>
      `\\x${(character.codePointAt(0) ?? 0).toString(16).padStart(2, "0")}`,
    );
  const packageReport = record(report.package);
  const node = record(packageReport["node"]);
  const database = record(report.db);
  const relayDatabase = record(report.relay_db);
  const daemon = record(report.daemon);
  const cli = record(report.cli);
  const remote = record(report.remotes);
  const connectivity = record(report.connectivity);
  const codexAdapter = record(report.runtime_adapters.codex);
  const claudeAdapter = record(report.runtime_adapters.claude);
  const clineAdapter = record(report.runtime_adapters.cline);
  const scopeName = report.scope.mode;
  const lines = [
    `Commons doctor: ${report.ok ? "OK" : "ISSUES FOUND"}`,
    `Package: agent-commons ${terminalSafe(packageReport["version"] ?? "unknown")} on Node ${terminalSafe(node["version"] ?? "unknown")}`,
    `Scope: ${terminalSafe(scopeName)}`,
    `CLI: ${terminalSafe(cli["resolved_path"] ?? "not found in PATH")}${cli["shadowed"] === true ? " (shadowed)" : ""}`,
    `Local database: ${database["exists"] === true ? `schema ${terminalSafe(database["schema_version"] ?? "unknown")}, integrity ${terminalSafe(database["integrity_check"] ?? "unknown")}` : "not present"}`,
    `Relay database: ${relayDatabase["exists"] === true ? relayDatabase["compatible"] === true ? `compatible, integrity ${terminalSafe(relayDatabase["integrity_check"] ?? "unknown")}` : "incompatible" : "not present"}`,
    `Relay: ${terminalSafe(remote["selected"] ?? "not selected")}${connectivity["attempted"] === true ? connectivity["ok"] === true ? " (connected)" : " (unreachable)" : ""}`,
    `Remote subscriptions: ${Number(daemon["subscription_targets"] ?? 0) === 0 ? "not configured" : `${terminalSafe(daemon["subscription_targets"])} configured, daemon ${daemon["http_healthy"] === true && daemon["pid_alive"] === true ? daemon["subscriptions_ready"] === true ? "ready" : "not ready" : "unavailable"}`}`,
    `Codex lifecycle hooks: ${codexAdapter["configured"] === true ? `${terminalSafe(codexAdapter["hook_scope"] ?? "unknown")} scope, ${codexAdapter["up_to_date"] === true ? "current" : "stale"}, trust/enablement/execution unverified` : "not installed (Skill-only)"}`,
    `Claude Code lifecycle hooks: ${claudeAdapter["configured"] === true ? `${terminalSafe(claudeAdapter["hook_scope"] ?? "unknown")} scope, ${claudeAdapter["up_to_date"] === true ? "current" : "stale"}, ${claudeAdapter["execution_status"] === "configured_disabled" ? "disabled by settings" : "execution unverified"}` : "not installed (Skill-only)"}`,
    `Cline lifecycle hooks: ${clineAdapter["configured"] === true ? `${terminalSafe(clineAdapter["hook_scope"] ?? "unknown")} scope, ${clineAdapter["up_to_date"] === true ? "current" : "stale"}, execution and host fail-closed behavior unverified` : "not installed (Skill-only)"}`,
  ];
  if (report.repaired.length > 0) {
    lines.push("", "Repaired:", ...report.repaired.map((item) => `- ${terminalSafe(item)}`));
  }
  if (report.errors.length > 0) {
    lines.push("", "Errors:", ...report.errors.map((item) => `- ${terminalSafe(item)}`));
  }
  if (report.warnings.length > 0) {
    lines.push("", "Warnings:", ...report.warnings.map((item) => `- ${terminalSafe(item)}`));
  }
  return `${lines.join("\n")}\n`;
}
