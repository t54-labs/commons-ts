import {createHash, randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  renameSync,
  rmSync,
  statSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import {homedir} from "node:os";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {
  clineBootstrapRulePath,
  readBoundedFileDescriptor,
  skillInstallationLayout,
} from "../config/index.js";
import type {
  CommonsEnvironment,
  CommonsPaths,
  SkillInstallScope,
  SkillRuntime,
} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {parseOptions} from "./argv.js";

interface InstallLocation {
  target: SkillRuntime;
  scope: SkillInstallScope;
  path: string;
  rule_path?: string;
}

interface DuplicateSkill {
  runtime: SkillRuntime;
  scope: SkillInstallScope;
  canonical_path: string;
  path: string;
  same_content: boolean;
  kind: "competing" | "legacy";
}

export interface InstallSkillResult {
  ok: true;
  version: string;
  skill_sha256: string;
  installed: InstallLocation[];
  duplicates: DuplicateSkill[];
  cli: {
    shim_path: string;
    shim_exists: boolean;
  };
}

export interface InstallSkillDependencies {
  version: string;
  paths: CommonsPaths;
  environment: CommonsEnvironment;
  cwd: string;
  sourceDirectory?: string;
}

export const installSkillUsage =
  "usage: commons install-skill [--target {codex,claude,claude-code,cline,both,all}] " +
  "[--scope {user,project}] [--project-dir PROJECT_DIR]";

const maximumSkillAssetBytes = 1_048_576;

function checksum(content: Uint8Array): string {
  return createHash("sha256").update(content).digest("hex");
}

function configuredHome(environment: CommonsEnvironment): string {
  return resolve(environment["HOME"] ?? environment["USERPROFILE"] ?? homedir());
}

function selectedTargets(value: string): SkillRuntime[] {
  if (value === "all") return ["codex", "claude", "cline"];
  if (value === "both") return ["codex", "claude"];
  if (value === "claude-code") return ["claude"];
  return [value as SkillRuntime];
}

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

function metadataIfPresent(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch (error: unknown) {
    if (nodeErrorCode(error) === "ENOENT") return null;
    throw new CommonsError(`unable to inspect Skill installation path: ${path}`, {
      code: "skill_destination_unreadable",
      details: {path},
      remediation: "Check the destination permissions and retry the installation.",
      cause: error,
    });
  }
}

function unsafeDestination(path: string): never {
  throw new CommonsError(`refusing to install into unsafe Skill destination: ${path}`, {
    code: "unsafe_skill_destination",
    details: {path},
    remediation:
      "Replace every destination component below the selected home or project root with real directories, then retry.",
  });
}

function descendantSegments(root: string, path: string): string[] {
  const normalizedRoot = resolve(root);
  const normalizedPath = resolve(path);
  const descendant = relative(normalizedRoot, normalizedPath);
  if (
    descendant === ".." ||
    descendant.startsWith(`..${sep}`) ||
    isAbsolute(descendant)
  ) {
    unsafeDestination(normalizedPath);
  }
  return descendant.split(sep).filter(Boolean);
}

function assertRootIsDirectory(root: string): void {
  const metadata = metadataIfPresent(root);
  if (metadata === null) return;
  if (!metadata.isSymbolicLink() && metadata.isDirectory()) return;
  if (metadata.isSymbolicLink()) {
    try {
      if (statSync(root).isDirectory()) return;
    } catch {
      unsafeDestination(root);
    }
  }
  unsafeDestination(root);
}

function assertDirectoryTreeIsSafe(root: string, path: string): void {
  assertRootIsDirectory(root);
  let current = resolve(root);
  for (const segment of descendantSegments(root, path)) {
    current = join(current, segment);
    const metadata = metadataIfPresent(current);
    if (metadata === null) return;
    if (metadata.isSymbolicLink() || !metadata.isDirectory()) unsafeDestination(current);
  }
}

function assertFileIsSafe(path: string): void {
  const metadata = metadataIfPresent(path);
  if (metadata === null || metadata.isFile()) return;
  throw new CommonsError(`refusing to replace unsafe Skill file: ${path}`, {
    code: "unsafe_skill_destination",
    details: {path},
    remediation: "Replace the destination with a regular file or remove it, then retry.",
  });
}

function ensureDirectory(root: string, path: string): void {
  assertDirectoryTreeIsSafe(root, path);
  mkdirSync(path, {mode: 0o755, recursive: true});
  assertDirectoryTreeIsSafe(root, path);
}

function atomicWrite(root: string, path: string, content: Uint8Array): void {
  const parent = dirname(path);
  ensureDirectory(root, parent);
  assertFileIsSafe(path);
  const temporary = join(
    parent,
    `.${basename(path)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      temporary,
      constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeFileSync(descriptor, content);
    fchmodSync(descriptor, 0o644);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = null;
    assertDirectoryTreeIsSafe(root, parent);
    assertFileIsSafe(path);
    renameSync(temporary, path);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
    rmSync(temporary, {force: true});
  }
}

function readPackagedAsset(path: string, label: string): Buffer {
  const metadata = metadataIfPresent(path);
  if (metadata === null || !metadata.isFile()) {
    throw new CommonsError(`${label} is missing: ${path}`, {
      code: "skill_source_missing",
      remediation: "Reinstall the agent-commons npm package and retry.",
    });
  }
  if (metadata.size > maximumSkillAssetBytes) {
    throw new CommonsError(`${label} exceeds the packaged asset limit: ${path}`, {
      code: "skill_source_too_large",
      details: {path, maximum_bytes: maximumSkillAssetBytes, actual_bytes: metadata.size},
      remediation: "Reinstall the agent-commons npm package and retry.",
    });
  }
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY
        | (constants.O_NONBLOCK ?? 0)
        | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || opened.dev !== metadata.dev
      || opened.ino !== metadata.ino
    ) {
      throw new CommonsError(`${label} changed while it was being read: ${path}`, {
        code: "skill_source_unreadable",
        remediation: "Reinstall the agent-commons npm package and retry.",
      });
    }
    const content = readBoundedFileDescriptor(descriptor, maximumSkillAssetBytes);
    if (content === null) {
      throw new CommonsError(`${label} exceeds the packaged asset limit: ${path}`, {
        code: "skill_source_too_large",
        details: {path, maximum_bytes: maximumSkillAssetBytes},
        remediation: "Reinstall the agent-commons npm package and retry.",
      });
    }
    return content;
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw new CommonsError(`unable to read ${label}: ${path}`, {
      code: "skill_source_unreadable",
      remediation: "Reinstall the agent-commons npm package and retry.",
      cause: error,
    });
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function hashInstalledSkill(path: string): string | null {
  let descriptor: number | null = null;
  try {
    const file = join(path, "SKILL.md");
    const metadata = lstatSync(file);
    if (!metadata.isFile() || metadata.size > maximumSkillAssetBytes) return null;
    descriptor = openSync(
      file,
      constants.O_RDONLY
        | (constants.O_NONBLOCK ?? 0)
        | (constants.O_NOFOLLOW ?? 0),
    );
    const opened = fstatSync(descriptor);
    if (
      !opened.isFile()
      || opened.dev !== metadata.dev
      || opened.ino !== metadata.ino
    ) {
      return null;
    }
    const content = readBoundedFileDescriptor(descriptor, maximumSkillAssetBytes);
    return content === null ? null : checksum(content);
  } catch {
    return null;
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

function detectDuplicates(
  targets: readonly SkillRuntime[],
  scope: SkillInstallScope,
  home: string,
  project: string,
  expectedHash: string,
): DuplicateSkill[] {
  const duplicates: DuplicateSkill[] = [];
  for (const target of targets) {
    const paths = skillInstallationLayout(target, scope, {home, project});
    for (const alternative of paths.alternatives) {
      const hash = hashInstalledSkill(alternative.path);
      if (hash === null) continue;
      duplicates.push({
        runtime: target,
        scope,
        canonical_path: paths.canonical,
        path: alternative.path,
        same_content: hash === expectedHash,
        kind: alternative.kind,
      });
    }
  }
  return duplicates;
}

export function executeInstallSkillCommand(
  argv: readonly string[],
  dependencies: InstallSkillDependencies,
): {value: InstallSkillResult | string; exitCode: number} {
  if (argv.includes("-h") || argv.includes("--help")) {
    return {value: installSkillUsage, exitCode: 0};
  }
  const options = parseOptions(
    argv,
    [
      {
        name: "--target",
        choices: ["codex", "claude", "claude-code", "cline", "both", "all"],
      },
      {name: "--scope", choices: ["user", "project"]},
      {name: "--project-dir"},
    ],
    installSkillUsage,
  );
  const targets = selectedTargets(options["target"] ?? "both");
  const scope = (options["scope"] ?? "user") as SkillInstallScope;
  const project = resolve(dependencies.cwd, options["project_dir"] ?? ".");
  const home = configuredHome(dependencies.environment);
  const roots = {home, project};
  const source =
    dependencies.sourceDirectory ?? fileURLToPath(new URL("../../skill", import.meta.url));
  const skillFile = join(source, "SKILL.md");
  const skill = readPackagedAsset(skillFile, "canonical Commons Skill");
  const clineRule = targets.includes("cline")
    ? readPackagedAsset(join(source, "cline-rule.md"), "canonical Cline bootstrap rule")
    : null;
  const skillSha256 = checksum(skill);
  const installed: InstallLocation[] = [];

  for (const target of targets) {
    const paths = skillInstallationLayout(target, scope, roots);
    const root = scope === "user" ? home : project;
    assertDirectoryTreeIsSafe(root, paths.canonical);
    if (target === "cline") {
      assertDirectoryTreeIsSafe(root, dirname(clineBootstrapRulePath(scope, roots)));
    }
  }

  for (const target of targets) {
    const paths = skillInstallationLayout(target, scope, roots);
    const root = scope === "user" ? home : project;
    ensureDirectory(root, paths.canonical);
    atomicWrite(root, join(paths.canonical, "SKILL.md"), skill);
    if (target !== "cline") {
      installed.push({target, scope, path: paths.canonical});
      continue;
    }
    if (clineRule === null) {
      throw new CommonsError("canonical Cline bootstrap rule was not loaded", {
        code: "skill_source_missing",
        remediation: "Reinstall the agent-commons npm package and retry.",
      });
    }
    const rulePath = clineBootstrapRulePath(scope, roots);
    atomicWrite(root, rulePath, clineRule);
    installed.push({target, scope, path: paths.canonical, rule_path: rulePath});
  }

  return {
    value: {
      ok: true,
      version: dependencies.version,
      skill_sha256: skillSha256,
      installed,
      duplicates: detectDuplicates(targets, scope, home, project, skillSha256),
      cli: {
        shim_path: join(dependencies.paths.bin, "commons"),
        shim_exists: existsSync(join(dependencies.paths.bin, "commons")),
      },
    },
    exitCode: 0,
  };
}
