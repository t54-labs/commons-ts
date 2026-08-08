import {basename, isAbsolute, relative, resolve, sep} from "node:path";
import {canonicalResourceId} from "../core/index.js";
import type {RuntimeHookEnvelope} from "./protocol.js";

export interface RuntimeResourceMappingContext {
  workspace_root: string;
  workspace_key: string;
  git_branch: string | null;
  device_key: string;
}

export interface RuntimeProtectedResource {
  resource_id: string;
  mode: "write" | "exclusive" | "maintenance";
  ttl: string;
  reason: string;
}

export type RuntimeResourceMapping =
  | {disposition: "read_only"; resources: []}
  | {disposition: "guarded" | "delegated"; resources: RuntimeProtectedResource[]}
  | {
      disposition: "deny";
      resources: [];
      reason_code: string;
      reason: string;
      remediation: string;
    };

const readOnlyToolNames = new Set([
  "glob",
  "grep",
  "list",
  "list_files",
  "ls",
  "read",
  "read_file",
  "search",
  "search_files",
  "view_image",
]);

const fileWriteToolNames = new Set([
  "apply_patch",
  "delete_file",
  "edit",
  "edit_file",
  "replace_in_file",
  "write",
  "write_file",
  "write_to_file",
]);

const shellToolNames = new Set(["bash", "execute_command", "run_command", "shell"]);

const readOnlyShellCommands = new Set([
  "basename",
  "cat",
  "cut",
  "dirname",
  "du",
  "grep",
  "head",
  "ls",
  "pwd",
  "rg",
  "sed",
  "stat",
  "tail",
  "uname",
  "wc",
  "which",
]);

const readOnlyGitCommands = new Set([
  "blame",
  "diff",
  "grep",
  "log",
  "ls-files",
  "merge-base",
  "rev-list",
  "rev-parse",
  "show",
  "status",
]);

const branchGitMutations = new Set([
  "add",
  "am",
  "checkout",
  "cherry-pick",
  "commit",
  "merge",
  "rebase",
  "reset",
  "restore",
  "revert",
  "stash",
  "switch",
  "tag",
]);

const repositoryGitMutations = new Set([
  "branch",
  "clean",
  "fetch",
  "gc",
  "maintenance",
  "pull",
  "remote",
  "repack",
  "update-ref",
]);

const obviousExternalSideEffect =
  /(?:^|\s)(?:alembic|ansible(?:-playbook)?|aws|az|chmod|chown|cp|curl\b[^\n]*(?:-x\s+|--request\s+|-[a-z]*[x])[ \t]*(?:post|put|patch|delete)|docker|flyctl|gcloud|gh\s+(?:pr\s+merge|release|repo)|helm|heroku|kubectl|ln|mkdir|mv|npm\s+(?:install|publish|uninstall)|npx\s+.*(?:deploy|publish)|pnpm\s+(?:add|deploy|install|publish|remove)|psql|rm|scp|ssh|systemctl|terraform|touch|yarn\s+(?:add|install|publish|remove))(?:\s|$)|(?:^|\s)(?:deploy|migrate|restart)(?:\s|$)|(?:>|>>)/iu;

function deny(reasonCode: string, reason: string, remediation: string): RuntimeResourceMapping {
  return {disposition: "deny", resources: [], reason_code: reasonCode, reason, remediation};
}

function encodedSegments(value: string): string {
  return value
    .replaceAll("\\", "/")
    .split("/")
    .filter(Boolean)
    .map((segment) => encodeURIComponent(segment.normalize("NFKC")))
    .join("/");
}

function resource(
  namespace: string,
  target: string,
  mode: RuntimeProtectedResource["mode"],
  ttl: string,
  reason: string,
): RuntimeProtectedResource {
  return {resource_id: canonicalResourceId(`${namespace}:${target}`), mode, ttl, reason};
}

function workspaceTarget(context: RuntimeResourceMappingContext): string {
  return encodedSegments(context.workspace_key);
}

function pathResource(
  rawPath: string,
  envelope: RuntimeHookEnvelope,
  context: RuntimeResourceMappingContext,
): RuntimeProtectedResource | null {
  const root = resolve(context.workspace_root);
  const candidate = resolve(
    isAbsolute(rawPath) ? rawPath : resolve(envelope.workspace.cwd, rawPath),
  );
  const descendant = relative(root, candidate);
  if (
    descendant === ""
    || descendant === ".."
    || descendant.startsWith(`..${sep}`)
    || isAbsolute(descendant)
  ) {
    return null;
  }
  return resource(
    "path",
    `${workspaceTarget(context)}/${encodedSegments(descendant)}`,
    "write",
    "15m",
    "runtime file write",
  );
}

function inputString(input: object, keys: readonly string[]): string | null {
  const record = input as Record<string, unknown>;
  for (const key of keys) {
    const value = record[key];
    if (typeof value === "string" && value.trim()) return value;
  }
  return null;
}

function patchPaths(command: string): string[] {
  const paths: string[] = [];
  for (const line of command.split(/\r\n|\n|\r/u)) {
    const match = /^\*\*\* (?:Add|Delete|Update) File: (.+)$/u.exec(line)
      ?? /^\*\*\* Move to: (.+)$/u.exec(line);
    if (match?.[1]?.trim()) paths.push(match[1].trim());
  }
  return paths;
}

function filePaths(toolName: string, input: object): string[] {
  const record = input as Record<string, unknown>;
  if (toolName === "apply_patch") {
    const command = inputString(record, ["command", "patch"]);
    return command ? patchPaths(command) : [];
  }
  const paths = new Set<string>();
  const direct = inputString(record, ["file_path", "filePath", "path", "target_file", "targetFile"]);
  if (direct) paths.add(direct);
  const collection = record["paths"];
  if (Array.isArray(collection)) {
    for (const value of collection) {
      if (typeof value === "string" && value.trim()) paths.add(value.trim());
    }
  }
  return [...paths];
}

function mapFileWrite(
  envelope: RuntimeHookEnvelope,
  context: RuntimeResourceMappingContext,
): RuntimeResourceMapping {
  const tool = envelope.tool;
  if (!tool) return deny("runtime_tool_missing", "Tool metadata is missing.", "Retry the hook.");
  const paths = filePaths(tool.name.toLowerCase(), tool.input);
  if (paths.length === 0) {
    return deny(
      "runtime_side_effect_unmapped",
      "The file mutation has no bounded path Commons can protect.",
      "Use a structured file tool with a workspace path or run a Commons guarded command.",
    );
  }
  const resources: RuntimeProtectedResource[] = [];
  for (const path of paths) {
    const mapped = pathResource(path, envelope, context);
    if (!mapped) {
      return deny(
        "runtime_path_outside_workspace",
        "The file mutation targets the workspace root or a path outside the enrolled workspace.",
        "Enroll the target workspace separately or ask the user before changing an external path.",
      );
    }
    resources.push(mapped);
  }
  const unique = new Map(resources.map((item) => [item.resource_id, item]));
  return {
    disposition: "guarded",
    resources: [...unique.values()].sort((left, right) =>
      left.resource_id.localeCompare(right.resource_id)),
  };
}

function simpleShellWords(command: string): string[] | null {
  const words: string[] = [];
  let current = "";
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (const character of command.trim()) {
    if (escaped) {
      current += character;
      escaped = false;
      continue;
    }
    if (character === "\\" && quote !== "'") {
      escaped = true;
      continue;
    }
    if (quote) {
      if (character === quote) quote = null;
      else current += character;
      continue;
    }
    if (character === "'" || character === '"') {
      quote = character;
      continue;
    }
    if (/[;&|<>`$(){}]/u.test(character)) return null;
    if (/\s/u.test(character)) {
      if (current) {
        words.push(current);
        current = "";
      }
      continue;
    }
    current += character;
  }
  if (escaped || quote) return null;
  if (current) words.push(current);
  return words;
}

function executableName(value: string): string {
  return basename(value).toLowerCase();
}

function sedMayMutate(words: readonly string[]): boolean {
  let positionalExpressionSeen = false;
  for (let index = 1; index < words.length; index += 1) {
    const word = words[index] ?? "";
    if (
      word === "-f"
      || word.startsWith("--file=")
      || word === "--file"
      || word.startsWith("--in-place")
      || /^-[^-]*i/u.test(word)
    ) {
      return true;
    }
    if (word === "-e" || word === "--expression") {
      const expression = words[index + 1] ?? "";
      if (/\b(?:e|w)\b/u.test(expression)) return true;
      index += 1;
      continue;
    }
    if (word.startsWith("--expression=")) {
      if (/\b(?:e|w)\b/u.test(word.slice("--expression=".length))) return true;
      continue;
    }
    if (word.startsWith("-")) continue;
    if (!positionalExpressionSeen) {
      positionalExpressionSeen = true;
      if (/\b(?:e|w)\b/u.test(word)) return true;
    }
  }
  return false;
}

function explicitResource(words: readonly string[]): string | null {
  for (let index = 0; index < words.length; index += 1) {
    const word = words[index];
    if (word === "--resource") return words[index + 1] ?? null;
    if (word?.startsWith("--resource=")) return word.slice("--resource=".length) || null;
  }
  return null;
}

function delegatedCommonsWrapper(words: readonly string[]): RuntimeResourceMapping | null {
  if (words[0] === undefined || executableName(words[0]) !== "commons") return null;
  const command = `${words[1] ?? ""} ${words[2] ?? ""}`.trim();
  const configuration = new Map<
    string,
    {mode: RuntimeProtectedResource["mode"]; ttl: string}
  >([
    ["db migrate", {mode: "maintenance", ttl: "30m"}],
    ["deploy staging", {mode: "exclusive", ttl: "30m"}],
    ["git push", {mode: "write", ttl: "15m"}],
    ["server restart", {mode: "exclusive", ttl: "10m"}],
  ]);
  const policy = configuration.get(command);
  if (!policy) return {disposition: "read_only", resources: []};
  const requested = explicitResource(words);
  if (!requested) {
    return deny(
      "runtime_side_effect_unmapped",
      "The Commons guarded wrapper is missing its canonical resource.",
      "Pass --resource <namespace>:<target> to the wrapper.",
    );
  }
  let protectedResource: RuntimeProtectedResource;
  try {
    protectedResource = {
      resource_id: canonicalResourceId(requested),
      mode: policy.mode,
      ttl: policy.ttl,
      reason: "Commons guarded wrapper",
    };
  } catch {
    return deny(
      "invalid_resource_id",
      "The Commons guarded wrapper resource is invalid.",
      "Use a canonical <namespace>:<target> resource.",
    );
  }
  return {disposition: "delegated", resources: [protectedResource]};
}

function gitSubcommand(words: readonly string[]): string | null {
  let index = 1;
  while (index < words.length) {
    const value = words[index];
    if (value === "-C" || value === "--git-dir" || value === "--work-tree") {
      index += 2;
      continue;
    }
    if (value?.startsWith("--git-dir=") || value?.startsWith("--work-tree=")) {
      index += 1;
      continue;
    }
    if (value?.startsWith("-")) {
      index += 1;
      continue;
    }
    return value?.toLowerCase() ?? null;
  }
  return null;
}

function mapGit(
  words: readonly string[],
  context: RuntimeResourceMappingContext,
): RuntimeResourceMapping {
  const subcommand = gitSubcommand(words);
  if (!subcommand || readOnlyGitCommands.has(subcommand)) {
    return {disposition: "read_only", resources: []};
  }
  const target = workspaceTarget(context);
  if (subcommand === "push" || branchGitMutations.has(subcommand)) {
    if (!context.git_branch?.trim()) {
      return deny(
        "runtime_git_context_missing",
        "Commons cannot resolve the current Git branch for this mutation.",
        "Run the operation through commons git push or provide a validated runtime branch context.",
      );
    }
    return {
      disposition: "guarded",
      resources: [
        resource(
          "git-branch",
          `${target}/${encodedSegments(context.git_branch)}`,
          "write",
          "15m",
          subcommand === "push" ? "runtime git push" : "runtime git mutation",
        ),
      ],
    };
  }
  if (repositoryGitMutations.has(subcommand)) {
    return {
      disposition: "guarded",
      resources: [resource("git-repo", target, "write", "15m", "runtime git mutation")],
    };
  }
  return deny(
    "runtime_side_effect_unmapped",
    `The Git subcommand '${subcommand}' is not mapped to a safe Commons resource.`,
    "Use a documented read-only Git command or an explicit Commons guarded wrapper.",
  );
}

function mapShell(
  envelope: RuntimeHookEnvelope,
  context: RuntimeResourceMappingContext,
): RuntimeResourceMapping {
  const command = inputString(envelope.tool?.input ?? {}, ["command"]);
  if (!command) {
    return deny(
      "runtime_side_effect_unmapped",
      "The shell tool has no command Commons can inspect.",
      "Retry with a structured command input.",
    );
  }
  const words = simpleShellWords(command);
  if (!words || words.length === 0) {
    const gitMutation = /\bgit\b[^\n]*(?:\bpush\b|\bcommit\b|\bmerge\b|\brebase\b|\breset\b|\bfetch\b|\bpull\b)/iu.test(command);
    const unmappedSideEffect = obviousExternalSideEffect.test(command);
    return deny(
      gitMutation
        ? "runtime_side_effect_ambiguous"
        : unmappedSideEffect
          ? "runtime_side_effect_unmapped"
          : "runtime_shell_ambiguous",
      unmappedSideEffect
        ? "The shell command has an external or filesystem side effect without a canonical Commons resource."
        : "The compound shell command cannot be mapped to one deterministic resource set.",
      unmappedSideEffect
        ? "Use a Commons guarded wrapper with --resource, or a structured file tool for workspace edits."
        : "Split the command into individual tool calls or use a Commons guarded wrapper.",
    );
  }
  const delegated = delegatedCommonsWrapper(words);
  if (delegated) return delegated;
  const executable = executableName(words[0] ?? "");
  if (executable === "git") return mapGit(words, context);
  if (readOnlyShellCommands.has(executable)) {
    if (executable === "sed" && sedMayMutate(words)) {
      return deny(
        "runtime_side_effect_unmapped",
        "The sed command may write a file or execute another command.",
        "Use a structured Edit or apply_patch tool.",
      );
    }
    return {disposition: "read_only", resources: []};
  }
  if (
    ["npm", "pnpm", "yarn"].includes(executable)
    && words.some((word) => ["build", "check", "lint", "test", "typecheck"].includes(word))
    && !obviousExternalSideEffect.test(command)
  ) {
    return {disposition: "read_only", resources: []};
  }
  if (obviousExternalSideEffect.test(command)) {
    return deny(
      "runtime_side_effect_unmapped",
      "The shell command has an external or filesystem side effect without a canonical Commons resource.",
      "Use a Commons guarded wrapper with --resource, or a structured file tool for workspace edits.",
    );
  }
  return deny(
    "runtime_side_effect_unmapped",
    `The shell executable '${executable || "unknown"}' is not classified as read-only.`,
    "Use a documented read-only command or an explicit Commons guarded wrapper.",
  );
}

export function mapRuntimeToolResources(
  envelope: RuntimeHookEnvelope,
  context: RuntimeResourceMappingContext,
): RuntimeResourceMapping {
  if (envelope.event !== "tool_before" || !envelope.tool) {
    return {disposition: "read_only", resources: []};
  }
  const toolName = envelope.tool.name.toLowerCase();
  if (toolName.includes("browser") || toolName.includes("chrome")) {
    return {
      disposition: "guarded",
      resources: [
        resource(
          "browser-profile",
          `${encodedSegments(context.device_key)}/default`,
          "exclusive",
          "20m",
          "runtime browser control",
        ),
      ],
    };
  }
  if (fileWriteToolNames.has(toolName)) return mapFileWrite(envelope, context);
  if (shellToolNames.has(toolName)) return mapShell(envelope, context);
  if (readOnlyToolNames.has(toolName)) return {disposition: "read_only", resources: []};
  if (/(?:write|edit|delete|create|update|execute|run|send|publish|deploy|restart)/u.test(toolName)) {
    return deny(
      "runtime_side_effect_unmapped",
      `The tool '${envelope.tool.name}' may mutate state but has no canonical Commons mapping.`,
      "Use a supported structured tool or an explicit Commons guarded wrapper.",
    );
  }
  return deny(
    "runtime_side_effect_unmapped",
    `The tool '${envelope.tool.name}' is not in the explicit read-only allowlist and has no canonical Commons mapping.`,
    "Use a supported read-only tool, a supported structured tool, or an explicit Commons guarded wrapper.",
  );
}
