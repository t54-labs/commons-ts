import {realpathSync} from "node:fs";
import {homedir} from "node:os";
import {join, resolve as resolvePath} from "node:path";
import {spawnSync} from "node:child_process";
import {minimatch} from "minimatch";
import {parse} from "smol-toml";
import {CommonsError} from "../contracts/index.js";
import {withFileLockAcquisitionMutex} from "../process/file-lock-mutex.js";
import {readBoundedTextFile, writePrivateFileAtomically} from "./filesystem.js";
import type {AtomicFileWriteFaultInjector} from "./filesystem.js";
import type {CommonsPaths} from "./paths.js";
import {ensureBaseDirectories} from "./paths.js";

export type ScopeMode = "remote" | "local" | "disabled";

export interface GitInspector {
  findRoot(workspace: string): string | null;
  remoteUrl(workspace: string): string | null;
}

export interface ResolvedScope {
  mode: ScopeMode | "unknown";
  source: "project" | "global-rule" | "default";
  workspace: string;
  project_config: string;
  remote: string | null;
  project: string | null;
  scope: string | null;
  needs_user_decision: boolean;
  prompt?: string;
}

export interface ScopeEnrollment {
  workspace?: string;
  mode: ScopeMode;
  remote?: string;
  project?: string;
  scope?: string;
}

export interface WorkspaceRule {
  matchPath?: string;
  matchGitRemote?: string;
  mode: ScopeMode;
  remote?: string;
  project?: string;
  scope?: string;
}

export interface ScopeManagerOptions {
  paths: CommonsPaths;
  git?: GitInspector;
  platform?: NodeJS.Platform;
  processId?: number;
  writeFaultInjector?: AtomicFileWriteFaultInjector;
}

export interface ScopeManager {
  resolve(workspace?: string): ResolvedScope;
  enroll(enrollment: ScopeEnrollment): ResolvedScope;
  addRule(rule: WorkspaceRule): {ok: true; config: string; rule: Record<string, string>};
  renderProjectConfig(enrollment: Omit<ScopeEnrollment, "workspace">): string;
}

type UnknownTable = Record<string, unknown>;

const validModes = new Set<ScopeMode>(["remote", "local", "disabled"]);
const maximumScopeConfigurationBytes = 1_048_576;

function expandUser(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

function canonicalPath(value: string): string {
  const absolute = resolvePath(expandUser(value));
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function createDefaultGitInspector(): GitInspector {
  function run(workspace: string, args: string[]): string | null {
    const result = spawnSync("git", ["-C", workspace, ...args], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    });
    if (result.error || result.status !== 0) return null;
    const value = result.stdout.trim();
    return value || null;
  }
  return {
    findRoot: (workspace) => run(workspace, ["rev-parse", "--show-toplevel"]),
    remoteUrl: (workspace) => run(workspace, ["config", "--get", "remote.origin.url"]),
  };
}

function asTable(value: unknown): UnknownTable | null {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return null;
  return value as UnknownTable;
}

function readToml(path: string): UnknownTable | null {
  const content = readBoundedTextFile(path, {
    maximumBytes: maximumScopeConfigurationBytes,
    allowMissing: true,
    label: "Commons TOML config",
    tooLargeCode: "scope_config_too_large",
    unreadableCode: "scope_config_unreadable",
  });
  if (content === null) return null;
  try {
    return parse(content) as UnknownTable;
  } catch (error: unknown) {
    throw new CommonsError(`invalid TOML config: ${path}`, {cause: error});
  }
}

function optionalString(value: unknown): string | null {
  if (value === null || value === undefined || value === "") return null;
  return String(value);
}

export function scopePathVariants(value: string, platform: NodeJS.Platform): string[] {
  const variants = new Set([value]);
  if (value.startsWith("/private/var/")) variants.add(value.replace("/private/var/", "/var/"));
  if (value.startsWith("/var/")) variants.add(value.replace("/var/", "/private/var/"));
  if (platform === "darwin") {
    for (const [source, alias] of [["/tmp", "/private/tmp"], ["/private/tmp", "/tmp"]] as const) {
      if (value === source) {
        variants.add(alias);
      } else if (value.startsWith(`${source}/`)) {
        variants.add(`${alias}${value.slice(source.length)}`);
      }
    }
  }
  return [...variants];
}

function matchesRule(
  rule: UnknownTable,
  workspace: string,
  remoteUrl: string | null,
  platform: NodeJS.Platform,
): boolean {
  const matchPath = optionalString(rule["match_path"]);
  if (matchPath) {
    const patterns = scopePathVariants(expandUser(matchPath), platform);
    const workspaces = scopePathVariants(workspace, platform);
    if (
      workspaces.some((value) =>
        patterns.some((pattern) => minimatch(value, pattern, {dot: true, nocase: false, nonegate: true})),
      )
    ) {
      return true;
    }
  }
  const matchGitRemote = optionalString(rule["match_git_remote"]);
  return Boolean(
    matchGitRemote &&
      remoteUrl &&
      minimatch(remoteUrl, matchGitRemote, {dot: true, nocase: false, nonegate: true}),
  );
}

function normalizeEntry(
  entry: UnknownTable,
  source: ResolvedScope["source"],
  workspace: string,
  projectConfig: string,
): ResolvedScope {
  const modeValue = optionalString(entry["mode"])?.trim().toLowerCase() ?? "";
  if (!validModes.has(modeValue as ScopeMode)) {
    throw new CommonsError(`invalid Commons scope mode: ${modeValue || "<empty>"}`);
  }
  const mode = modeValue as ScopeMode;
  const remote = optionalString(entry["remote"]);
  const project = optionalString(entry["project"]);
  let scope = optionalString(entry["scope"]);
  if (mode === "remote") {
    if (!remote || !project) throw new CommonsError("remote Commons scope requires remote and project");
    scope ??= "work";
  } else if (mode === "local") {
    scope ??= "local";
  } else {
    scope ??= "disabled";
  }
  return {
    mode,
    source,
    workspace,
    project_config: projectConfig,
    remote,
    project,
    scope,
    needs_user_decision: false,
  };
}

function tomlString(value: unknown): string {
  return JSON.stringify(String(value));
}

export function createScopeManager(options: ScopeManagerOptions): ScopeManager {
  const git = options.git ?? createDefaultGitInspector();
  const paths = options.paths;
  const platform = options.platform ?? process.platform;

  function workspaceRoot(workspace = "."): string {
    const start = canonicalPath(workspace);
    const root = git.findRoot(start);
    return root ? canonicalPath(root) : start;
  }

  function projectConfigPath(workspace?: string): string {
    return join(workspaceRoot(workspace), ".commons", "project.toml");
  }

  function resolveScope(workspace?: string): ResolvedScope {
    const root = workspaceRoot(workspace);
    const projectConfig = projectConfigPath(root);
    const projectData = readToml(projectConfig);
    if (projectData !== null) {
      const data = projectData;
      const commons = asTable(data["commons"]);
      if (!commons) throw new CommonsError(`missing [commons] section in ${projectConfig}`);
      return normalizeEntry(commons, "project", root, projectConfig);
    }

    const data = readToml(paths.config) ?? {};
    const rules = data["workspace_rules"];
    if (Array.isArray(rules)) {
      const remoteUrl = git.remoteUrl(root);
      for (const candidate of rules) {
        const rule = asTable(candidate);
        if (rule && matchesRule(rule, root, remoteUrl, platform)) {
          return normalizeEntry(rule, "global-rule", root, paths.config);
        }
      }
    }

    return {
      mode: "unknown",
      source: "default",
      workspace: root,
      project_config: projectConfig,
      remote: null,
      project: null,
      scope: null,
      needs_user_decision: true,
      prompt:
        "This workspace has no Commons scope. Ask the user whether it should be remote work, local-only, or disabled before registering with Commons.",
    };
  }

  function renderProjectConfig(enrollment: Omit<ScopeEnrollment, "workspace">): string {
    const lines = ["[commons]", `mode = ${tomlString(enrollment.mode)}`];
    if (enrollment.remote) lines.push(`remote = ${tomlString(enrollment.remote)}`);
    if (enrollment.project) lines.push(`project = ${tomlString(enrollment.project)}`);
    if (enrollment.scope) lines.push(`scope = ${tomlString(enrollment.scope)}`);
    return `${lines.join("\n")}\n`;
  }

  function enroll(enrollment: ScopeEnrollment): ResolvedScope {
    if (!validModes.has(enrollment.mode)) {
      throw new CommonsError(`invalid Commons scope mode: ${String(enrollment.mode)}`);
    }
    if (enrollment.mode === "remote" && (!enrollment.remote || !enrollment.project)) {
      throw new CommonsError("remote Commons scope requires --remote and --project");
    }
    const path = projectConfigPath(enrollment.workspace);
    writePrivateFileAtomically(path, renderProjectConfig(enrollment), {
      ...(options.processId === undefined ? {} : {processId: options.processId}),
      ...(options.writeFaultInjector
        ? {faultInjector: options.writeFaultInjector}
        : {}),
    });
    return resolveScope(workspaceRoot(enrollment.workspace));
  }

  function addRule(rule: WorkspaceRule): {ok: true; config: string; rule: Record<string, string>} {
    if (!rule.matchPath && !rule.matchGitRemote) {
      throw new CommonsError("workspace rule requires --match-path or --match-git-remote");
    }
    if (rule.mode === "remote" && (!rule.remote || !rule.project)) {
      throw new CommonsError("remote workspace rule requires --remote and --project");
    }
    ensureBaseDirectories(paths);
    return withFileLockAcquisitionMutex(
      join(paths.state, "configuration-mutex.db"),
      () => {
        const current = readBoundedTextFile(paths.config, {
          maximumBytes: maximumScopeConfigurationBytes,
          allowMissing: true,
          label: "Commons TOML config",
          tooLargeCode: "scope_config_too_large",
          unreadableCode: "scope_config_unreadable",
        }) ?? "";
        const persisted: Record<string, string> = {};
        const values: Array<[string, string | undefined]> = [
          ["match_path", rule.matchPath],
          ["match_git_remote", rule.matchGitRemote],
          ["mode", rule.mode],
          ["remote", rule.remote],
          ["project", rule.project],
          ["scope", rule.scope],
        ];
        const lines = [current.trimEnd(), "", "[[workspace_rules]]"];
        for (const [key, value] of values) {
          if (value) {
            lines.push(`${key} = ${tomlString(value)}`);
            persisted[key] = value;
          }
        }
        writePrivateFileAtomically(paths.config, `${lines.join("\n").trimStart()}\n`, {
          ...(options.processId === undefined ? {} : {processId: options.processId}),
          ...(options.writeFaultInjector
            ? {faultInjector: options.writeFaultInjector}
            : {}),
        });
        return {ok: true, config: paths.config, rule: persisted};
      },
    );
  }

  return {
    resolve: resolveScope,
    enroll,
    addRule,
    renderProjectConfig,
  };
}
