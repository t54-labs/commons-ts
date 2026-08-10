import {createHash} from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  existsSync,
  fstatSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  statSync,
} from "node:fs";
import {basename, isAbsolute, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {Parser} from "tar";
import type {ReadEntry} from "tar";
import {defaultRepositoryRoot, git, repositoryPath, sha256} from "./repository.ts";

const canonicalRepository = "https://github.com/t54-labs/commons-ts";
const expectedPackageFiles = [
  "!dist/testing/**",
  "LICENSE",
  "NOTICE",
  "README.md",
  "dist/**/*.d.ts",
  "dist/**/*.js",
  "dist/**/*.json",
  "protocol",
  "skill",
];
const expectedBins = {
  commons: "./dist/cli/commons.js",
  commonsd: "./dist/cli/commonsd.js",
};
const requiredArchivePaths = [
  "package/LICENSE",
  "package/NOTICE",
  "package/README.md",
  "package/dist/cli/commons.js",
  "package/dist/cli/commonsd.js",
  "package/dist/index.d.ts",
  "package/dist/index.js",
  "package/package.json",
  "package/protocol/console.openapi.json",
  "package/protocol/console.schema.json",
  "package/skill/SKILL.md",
  "package/skill/cline-rule.md",
];
const allowedArchivePath =
  /^package\/(?:LICENSE|NOTICE|README\.md|package\.json|dist\/.+|protocol\/.+|skill\/.+)$/u;
const semverPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u;
const exactDependencyPattern = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/u;
const defaultArtifactLimits = {
  maximumArchiveBytes: 128 * 1024 * 1024,
  maximumEntries: 10_000,
  maximumFileBytes: 64 * 1024 * 1024,
};
const releaseWorkflowPath = ".github/workflows/release.yml";

export interface ReleaseFailure {
  code: string;
  path: string;
}

export interface ReleaseSourceResult {
  failures: ReleaseFailure[];
  name: string;
  version: string;
}

export interface TarballInspectionResult {
  entry_count: number;
  failures: ReleaseFailure[];
  sha256: string;
  source_map_count: number;
  tarball: string;
  unpacked_bytes: number;
}

export interface ProvenanceExpectation {
  gitCommit: string;
  packageName: string;
  repository: string;
  sha256: string;
  version: string;
  workflowPath: string;
  workflowRef: string;
}

export interface ExtractedFilesystemPolicy {
  executableFiles?: string[];
  requiredFiles: string[];
  schemaVersion: 1;
}

export interface ArtifactInspectionLimits {
  maximumArchiveBytes: number;
  maximumEntries: number;
  maximumFileBytes: number;
}

function objectValue(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stringArray(value: unknown): string[] | null {
  return Array.isArray(value) && value.every((item) => typeof item === "string")
    ? value
    : null;
}

function readJsonObject(path: string): Record<string, unknown> {
  const value = objectValue(JSON.parse(readFileSync(path, "utf8")) as unknown);
  if (!value) throw new Error(`invalid JSON object: ${basename(path)}`);
  return value;
}

function addFailure(failures: ReleaseFailure[], code: string, path: string): void {
  const sensitive =
    /[\0\r\n]/u.test(path) ||
    path.length > 256 ||
    /(?:AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{20,}|npm_[A-Za-z0-9]{20,}|pypi-[A-Za-z0-9_-]{24,})/u.test(
      path,
    ) ||
    /(?:\/Users\/(?!you(?:\/|$)|example(?:\/|$))|\/home\/(?!user(?:\/|$)|example(?:\/|$)))/u.test(
      path,
    );
  failures.push({code, path: sensitive ? `sha256:${sha256(path)}` : path});
}

function sorted(values: readonly string[]): string[] {
  return [...values].sort((left, right) => left.localeCompare(right));
}

function sameStrings(left: readonly string[], right: readonly string[]): boolean {
  return JSON.stringify(sorted(left)) === JSON.stringify(sorted(right));
}

export function sha256File(path: string): string {
  const digest = createHash("sha256");
  const descriptor = openSync(path, constants.O_RDONLY);
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    for (;;) {
      const bytes = readSync(descriptor, buffer, 0, buffer.length, null);
      if (bytes === 0) break;
      digest.update(buffer.subarray(0, bytes));
    }
  } finally {
    closeSync(descriptor);
  }
  return digest.digest("hex");
}

function validateDependencies(
  failures: ReleaseFailure[],
  packageJson: Record<string, unknown>,
): void {
  const dependencies = objectValue(packageJson["dependencies"]);
  if (!dependencies) {
    addFailure(failures, "dependencies_missing", "packages/agent-commons/package.json");
  }
  for (const field of [
    "dependencies",
    "devDependencies",
    "optionalDependencies",
    "peerDependencies",
  ] as const) {
    const values = objectValue(packageJson[field]);
    if (!values) continue;
    for (const [name, value] of Object.entries(values)) {
      if (typeof value !== "string" || !exactDependencyPattern.test(value)) {
        addFailure(
          failures,
          "dependency_not_exact_registry_version",
          `${field}:${name}`,
        );
      }
    }
  }
  if (packageJson["bundledDependencies"] !== undefined) {
    addFailure(failures, "bundled_dependencies_forbidden", "packages/agent-commons/package.json");
  }
}

function validateStrictRelease(
  root: string,
  version: string,
  tag: string,
  failures: ReleaseFailure[],
): void {
  if (tag !== `v${version}`) addFailure(failures, "tag_version_mismatch", "release-tag");
  if (version.includes("-")) addFailure(failures, "prerelease_version_tagged", "release-tag");
  const changelogPath = repositoryPath(root, "CHANGELOG.md");
  if (!existsSync(changelogPath)) {
    addFailure(failures, "changelog_missing", "CHANGELOG.md");
  } else if (!readFileSync(changelogPath, "utf8").includes(`## [${version}]`)) {
    addFailure(failures, "changelog_version_missing", "CHANGELOG.md");
  }
  const pin = `agent-commons@${version}`;
  for (const path of [
    "README.md",
    "docs/getting-started.md",
    "docs/team-onboarding.md",
    "packages/agent-commons/README.md",
    "packages/agent-commons/skill/SKILL.md",
  ]) {
    const absolute = repositoryPath(root, path);
    if (!existsSync(absolute)) addFailure(failures, "release_pin_document_missing", path);
    else if (!readFileSync(absolute, "utf8").includes(pin)) {
      addFailure(failures, "release_pin_missing", path);
    }
  }
  try {
    const head = git(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
    const taggedCommit = git(root, ["rev-parse", `refs/tags/${tag}^{commit}`])
      .toString("utf8")
      .trim();
    const tagType = git(root, ["cat-file", "-t", `refs/tags/${tag}`])
      .toString("utf8")
      .trim();
    const tagsAtHead = git(root, ["tag", "--points-at", "HEAD"])
      .toString("utf8")
      .split("\n")
      .filter(Boolean);
    const status = git(root, ["status", "--porcelain=v1", "--untracked-files=all"])
      .toString("utf8")
      .trim();
    if (head !== taggedCommit || !tagsAtHead.includes(tag)) {
      addFailure(failures, "release_tag_not_at_head", "release-tag");
    }
    if (tagType !== "tag") addFailure(failures, "release_tag_not_annotated", "release-tag");
    if (status) addFailure(failures, "release_worktree_not_clean", "git-worktree");
  } catch {
    addFailure(failures, "release_git_state_invalid", "release-tag");
  }
}

export function validateReleaseSource(root: string, tag?: string): ReleaseSourceResult {
  const normalizedRoot = resolve(root);
  const failures: ReleaseFailure[] = [];
  const rootPackage = readJsonObject(repositoryPath(normalizedRoot, "package.json"));
  const packagePath = repositoryPath(normalizedRoot, "packages/agent-commons/package.json");
  const packageJson = readJsonObject(packagePath);
  const rawName = stringValue(packageJson["name"]);
  const rawVersion = stringValue(packageJson["version"]);
  const name = rawName === "agent-commons" ? rawName : "invalid";
  const version = rawVersion && semverPattern.test(rawVersion) ? rawVersion : "invalid";
  if (rawName !== "agent-commons") addFailure(failures, "package_name", "packages/agent-commons/package.json");
  if (!rawVersion || !semverPattern.test(rawVersion)) {
    addFailure(failures, "package_version", "packages/agent-commons/package.json");
  }
  if (packageJson["private"] === true) addFailure(failures, "package_private", "packages/agent-commons/package.json");
  if (packageJson["type"] !== "module") addFailure(failures, "package_type", "packages/agent-commons/package.json");
  if (packageJson["license"] !== "Apache-2.0") addFailure(failures, "package_license", "packages/agent-commons/package.json");
  if (packageJson["author"] !== "T54 Labs") addFailure(failures, "package_author", "packages/agent-commons/package.json");
  if (typeof packageJson["description"] !== "string" || packageJson["description"].trim().length < 20) {
    addFailure(failures, "package_description", "packages/agent-commons/package.json");
  }
  if (packageJson["homepage"] !== `${canonicalRepository}#readme`) {
    addFailure(failures, "package_homepage", "packages/agent-commons/package.json");
  }
  const repository = objectValue(packageJson["repository"]);
  if (
    repository?.["type"] !== "git" ||
    repository["url"] !== `git+${canonicalRepository}.git`
  ) {
    addFailure(failures, "package_repository", "packages/agent-commons/package.json");
  }
  if (objectValue(packageJson["bugs"])?.["url"] !== `${canonicalRepository}/issues`) {
    addFailure(failures, "package_bugs", "packages/agent-commons/package.json");
  }
  const engines = objectValue(packageJson["engines"]);
  if (engines?.["node"] !== ">=24 <25" || engines["npm"] !== ">=11.5.1 <13") {
    addFailure(failures, "package_engines", "packages/agent-commons/package.json");
  }
  const bins = objectValue(packageJson["bin"]);
  if (
    !bins ||
    !sameStrings(Object.keys(bins), Object.keys(expectedBins)) ||
    Object.entries(expectedBins).some(([key, value]) => bins[key] !== value)
  ) {
    addFailure(failures, "package_bins", "packages/agent-commons/package.json");
  }
  const exports = objectValue(packageJson["exports"]);
  const rootExport = objectValue(exports?.["."]);
  if (
    !exports ||
    !sameStrings(Object.keys(exports), ["."]) ||
    rootExport?.["types"] !== "./dist/index.d.ts" ||
    rootExport["import"] !== "./dist/index.js"
  ) {
    addFailure(failures, "package_exports", "packages/agent-commons/package.json");
  }
  const files = stringArray(packageJson["files"]);
  if (!files || !sameStrings(files, expectedPackageFiles)) {
    addFailure(failures, "package_files_allowlist", "packages/agent-commons/package.json");
  }
  const publishConfig = objectValue(packageJson["publishConfig"]);
  if (publishConfig?.["access"] !== "public" || publishConfig["provenance"] !== true) {
    addFailure(failures, "package_publish_config", "packages/agent-commons/package.json");
  }
  const scripts = objectValue(packageJson["scripts"]);
  for (const lifecycle of ["preinstall", "install", "postinstall"]) {
    if (scripts?.[lifecycle] !== undefined) {
      addFailure(failures, "install_lifecycle_forbidden", `script:${lifecycle}`);
    }
  }
  if (rootPackage["packageManager"] !== "npm@11.19.0") {
    addFailure(failures, "root_package_manager", "package.json");
  }
  if (rootPackage["license"] !== "Apache-2.0") addFailure(failures, "root_license", "package.json");
  validateDependencies(failures, packageJson);

  for (const path of ["LICENSE", "NOTICE"] as const) {
    const rootPath = repositoryPath(normalizedRoot, path);
    const packageCopy = repositoryPath(normalizedRoot, `packages/agent-commons/${path}`);
    if (!existsSync(packageCopy)) addFailure(failures, "package_legal_file_missing", path);
    else if (sha256File(rootPath) !== sha256File(packageCopy)) {
      addFailure(failures, "package_legal_file_mismatch", path);
    }
  }
  for (const path of [
    "packages/agent-commons/README.md",
    "packages/agent-commons/protocol/console.openapi.json",
    "packages/agent-commons/protocol/console.schema.json",
    "packages/agent-commons/skill/SKILL.md",
    "packages/agent-commons/skill/cline-rule.md",
  ]) {
    if (!existsSync(repositoryPath(normalizedRoot, path))) {
      addFailure(failures, "package_asset_missing", path);
    }
  }
  if (tag) validateStrictRelease(normalizedRoot, version, tag, failures);
  return {failures: failures.sort(compareFailures), name, version};
}

function compareFailures(left: ReleaseFailure, right: ReleaseFailure): number {
  return `${left.path}\0${left.code}`.localeCompare(`${right.path}\0${right.code}`);
}

function safeArchivePath(path: string): boolean {
  if (path.includes("\\") || path.includes("\0") || isAbsolute(path)) return false;
  const parts = path.split("/");
  return parts[0] === "package" && !parts.some((part) => part === ".." || part === ".");
}

function searchableArtifactContent(data: Buffer): string {
  return data.toString("latin1").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "");
}

function artifactContentFailures(
  path: string,
  data: Buffer,
  maximumFileBytes = defaultArtifactLimits.maximumFileBytes,
): ReleaseFailure[] {
  if (data.length > maximumFileBytes) return [{code: "artifact_file_too_large", path}];
  const content = searchableArtifactContent(data);
  const rules: ReadonlyArray<[string, RegExp]> = [
    ["artifact_private_key", /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu],
    ["artifact_aws_key", /AKIA[0-9A-Z]{16}/gu],
    ["artifact_github_token", /gh[pousr]_[A-Za-z0-9]{20,}/gu],
    ["artifact_npm_token", /npm_[A-Za-z0-9]{20,}/gu],
    ["artifact_pypi_token", /pypi-[A-Za-z0-9_-]{24,}/gu],
    [
      "artifact_private_path",
      /(?:\/Users\/(?!you(?:\/|$)|example(?:\/|$))|\/home\/(?!user(?:\/|$)|example(?:\/|$)))[A-Za-z0-9._-]+/gu,
    ],
  ];
  return rules
    .filter(([, pattern]) => {
      pattern.lastIndex = 0;
      return pattern.test(content);
    })
    .map(([code]) => ({code, path}));
}

interface ArchiveEntrySnapshot {
  content: Buffer;
  mode: number;
  path: string;
}

class ArchiveLimitError extends Error {}

async function readTarball(path: string, limits: ArtifactInspectionLimits): Promise<{
  entries: Map<string, ArchiveEntrySnapshot>;
  failures: ReleaseFailure[];
  unpackedBytes: number;
}> {
  const entries = new Map<string, ArchiveEntrySnapshot>();
  const failures: ReleaseFailure[] = [];
  let unpackedBytes = 0;
  let entryCount = 0;
  let parser: Parser;
  parser = new Parser({
    file: path,
    strict: true,
    onReadEntry: (entry: ReadEntry): void => {
      entryCount += 1;
      if (entryCount > limits.maximumEntries) {
        entry.resume();
        parser.abort(new ArchiveLimitError("archive entry limit exceeded"));
        return;
      }
      const archivePath = entry.path;
      const regularFile = entry.type === "File" || entry.type === "OldFile";
      if (regularFile) unpackedBytes += entry.size;
      if (unpackedBytes > limits.maximumArchiveBytes) {
        entry.resume();
        parser.abort(new ArchiveLimitError("archive unpacked size limit exceeded"));
        return;
      }
      const collectContent =
        regularFile &&
        entry.size <= limits.maximumFileBytes &&
        unpackedBytes <= limits.maximumArchiveBytes;
      const chunks: Buffer[] = [];
      let collectedBytes = 0;
      entry.on("data", (chunk: Buffer) => {
        collectedBytes += chunk.length;
        if (collectContent && collectedBytes <= limits.maximumFileBytes) chunks.push(chunk);
      });
      entry.on("error", (error: unknown) => {
        parser.abort(error instanceof Error ? error : new Error("archive entry stream failed"));
      });
      entry.on("end", () => {
        if (!safeArchivePath(archivePath)) {
          addFailure(failures, "archive_path_unsafe", `sha256:${sha256(archivePath)}`);
          return;
        }
        if (entry.type === "Directory") return;
        if (entry.type !== "File" && entry.type !== "OldFile") {
          addFailure(failures, "archive_entry_type", archivePath);
          return;
        }
        if (entries.has(archivePath)) addFailure(failures, "archive_duplicate_path", archivePath);
        const content = Buffer.concat(chunks);
        if (!collectContent || content.length !== entry.size) {
          addFailure(failures, "artifact_file_too_large", archivePath);
        } else {
          entries.set(archivePath, {content, mode: entry.mode ?? 0, path: archivePath});
        }
      });
      entry.resume();
    },
  });
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const input = createReadStream(path);
    let settled = false;
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true;
      input.destroy();
      rejectPromise(error);
    };
    parser.once("error", fail);
    parser.once("end", () => {
      if (settled) return;
      settled = true;
      resolvePromise();
    });
    input.once("error", (error) => {
      parser.abort(error);
      fail(error);
    });
    input.pipe(parser as unknown as NodeJS.WritableStream);
  });
  return {entries, failures, unpackedBytes};
}

function validatePackagedJson(
  entry: ArchiveEntrySnapshot | undefined,
  expected: ReleaseSourceResult,
  failures: ReleaseFailure[],
): void {
  if (!entry) return;
  let packageJson: Record<string, unknown>;
  try {
    packageJson = objectValue(JSON.parse(entry.content.toString("utf8")) as unknown) ?? {};
  } catch {
    addFailure(failures, "archive_package_json_invalid", entry.path);
    return;
  }
  if (packageJson["name"] !== expected.name || packageJson["version"] !== expected.version) {
    addFailure(failures, "archive_package_identity", entry.path);
  }
  const bins = objectValue(packageJson["bin"]);
  if (
    !bins ||
    !sameStrings(Object.keys(bins), Object.keys(expectedBins)) ||
    Object.entries(expectedBins).some(([name, path]) => bins[name] !== path)
  ) {
    addFailure(failures, "archive_package_bins", entry.path);
  }
  const dependencies = objectValue(packageJson["dependencies"]);
  if (!dependencies || Object.values(dependencies).some((value) => typeof value !== "string" || !exactDependencyPattern.test(value))) {
    addFailure(failures, "archive_dependency_not_exact", entry.path);
  }
  const scripts = objectValue(packageJson["scripts"]);
  if (["preinstall", "install", "postinstall"].some((name) => scripts?.[name] !== undefined)) {
    addFailure(failures, "archive_install_lifecycle", entry.path);
  }
}

export async function inspectNpmTarball(
  root: string,
  tarball: string,
  source: ReleaseSourceResult,
  strictRelease = false,
  limits: ArtifactInspectionLimits = defaultArtifactLimits,
): Promise<TarballInspectionResult> {
  const normalizedRoot = resolve(root);
  const normalizedTarball = resolve(tarball);
  const failures: ReleaseFailure[] = [];
  for (const value of Object.values(limits)) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error("artifact limits must be positive safe integers");
  }
  if (statSync(normalizedTarball).size > limits.maximumArchiveBytes) {
    return {
      entry_count: 0,
      failures: [{code: "archive_compressed_size_limit", path: "tarball"}],
      sha256: "",
      source_map_count: 0,
      tarball: basename(normalizedTarball),
      unpacked_bytes: 0,
    };
  }
  const tarballDigest = sha256File(normalizedTarball);
  let archive: Awaited<ReturnType<typeof readTarball>>;
  try {
    archive = await readTarball(normalizedTarball, limits);
  } catch (error) {
    return {
      entry_count: 0,
      failures: [
        {
          code: error instanceof ArchiveLimitError ? "archive_resource_limit" : "archive_invalid",
          path: "tarball",
        },
      ],
      sha256: tarballDigest,
      source_map_count: 0,
      tarball: basename(normalizedTarball),
      unpacked_bytes: 0,
    };
  }
  const {entries, failures: tarFailures, unpackedBytes} = archive;
  failures.push(...tarFailures);
  for (const path of requiredArchivePaths) {
    if (!entries.has(path)) addFailure(failures, "archive_required_path_missing", path);
  }
  let sourceMapCount = 0;
  for (const entry of entries.values()) {
    if (artifactContentFailures(entry.path, Buffer.from(entry.path, "utf8")).length > 0) {
      addFailure(failures, "archive_sensitive_path", entry.path);
    }
    if (!allowedArchivePath.test(entry.path)) addFailure(failures, "archive_path_not_allowed", entry.path);
    if ((entry.mode & 0o022) !== 0 || (entry.mode & 0o7000) !== 0) {
      addFailure(failures, "archive_mode_unsafe", entry.path);
    }
    if (entry.path.endsWith(".map")) sourceMapCount += 1;
    if (/\.(?:py|pyc)$/u.test(entry.path) || entry.path.includes("/__pycache__/")) {
      addFailure(failures, "archive_python_content", entry.path);
    }
    if (/(?:^|\/)(?:\.env|\.npmrc|\.pypirc|\.commons)(?:\.|\/|$)/u.test(entry.path)) {
      addFailure(failures, "archive_private_state_path", entry.path);
    }
    if (/\.(?:db|sqlite|sqlite3|pem|key|p12|pfx|token)$/iu.test(entry.path)) {
      addFailure(failures, "archive_private_state_path", entry.path);
    }
    failures.push(...artifactContentFailures(entry.path, entry.content, limits.maximumFileBytes));
  }
  for (const path of ["package/dist/cli/commons.js", "package/dist/cli/commonsd.js"]) {
    const entry = entries.get(path);
    if (entry && (entry.mode & 0o111) === 0) addFailure(failures, "archive_bin_not_executable", path);
    if (entry && !entry.content.toString("utf8").startsWith("#!/usr/bin/env node\n")) {
      addFailure(failures, "archive_bin_shebang", path);
    }
  }
  validatePackagedJson(entries.get("package/package.json"), source, failures);
  for (const [archivePath, sourcePath] of [
    ["package/package.json", "packages/agent-commons/package.json"],
    ["package/LICENSE", "packages/agent-commons/LICENSE"],
    ["package/NOTICE", "packages/agent-commons/NOTICE"],
    ["package/README.md", "packages/agent-commons/README.md"],
    ["package/protocol/console.openapi.json", "packages/agent-commons/protocol/console.openapi.json"],
    ["package/protocol/console.schema.json", "packages/agent-commons/protocol/console.schema.json"],
    ["package/skill/SKILL.md", "packages/agent-commons/skill/SKILL.md"],
    ["package/skill/cline-rule.md", "packages/agent-commons/skill/cline-rule.md"],
  ] as const) {
    const entry = entries.get(archivePath);
    if (entry && sha256(entry.content) !== sha256File(repositoryPath(normalizedRoot, sourcePath))) {
      addFailure(failures, "archive_asset_mismatch", archivePath);
    }
  }
  if (strictRelease) {
    for (const entry of entries.values()) {
      if (entry.path.endsWith(".map")) addFailure(failures, "release_source_map", entry.path);
      if (entry.path.endsWith(".tsbuildinfo")) {
        addFailure(failures, "release_build_metadata", entry.path);
      }
      if (entry.path.startsWith("package/dist/testing/")) {
        addFailure(failures, "release_test_runtime", entry.path);
      }
    }
  }
  return {
    entry_count: entries.size,
    failures: failures.sort(compareFailures),
    sha256: tarballDigest,
    source_map_count: sourceMapCount,
    tarball: basename(normalizedTarball),
    unpacked_bytes: unpackedBytes,
  };
}

function statementFrom(value: unknown): Record<string, unknown> | null {
  const object = objectValue(value);
  if (!object) return null;
  return objectValue(object["statement"]) ?? object;
}

function normalizedRepository(value: string): string {
  return value.replace(/^git\+/u, "").replace(/\.git$/u, "").replace(/\/$/u, "");
}

export function verifyProvenanceStatement(
  value: unknown,
  expected: ProvenanceExpectation,
): ReleaseFailure[] {
  const failures: ReleaseFailure[] = [];
  const statement = statementFrom(value);
  if (!statement) return [{code: "provenance_statement_invalid", path: "provenance"}];
  if (statement["_type"] !== "https://in-toto.io/Statement/v1") {
    addFailure(failures, "provenance_statement_type", "provenance");
  }
  if (statement["predicateType"] !== "https://slsa.dev/provenance/v1") {
    addFailure(failures, "provenance_predicate_type", "provenance");
  }
  const subjects = Array.isArray(statement["subject"]) ? statement["subject"] : [];
  const expectedNames = new Set([
    `${expected.packageName}-${expected.version}.tgz`,
    `pkg:npm/${expected.packageName}@${expected.version}`,
  ]);
  const subjectMatches = subjects.some((subjectValue) => {
    const subject = objectValue(subjectValue);
    const digest = objectValue(subject?.["digest"]);
    return (
      typeof subject?.["name"] === "string" &&
      expectedNames.has(subject["name"]) &&
      digest?.["sha256"] === expected.sha256
    );
  });
  if (!subjectMatches) addFailure(failures, "provenance_subject_digest", "provenance");

  const predicate = objectValue(statement["predicate"]);
  const buildDefinition = objectValue(predicate?.["buildDefinition"]);
  const external = objectValue(buildDefinition?.["externalParameters"]);
  const workflow = objectValue(external?.["workflow"]);
  const buildType = stringValue(buildDefinition?.["buildType"]) ?? "";
  if (buildType !== "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1") {
    addFailure(failures, "provenance_build_type", "provenance");
  }
  const repository = stringValue(workflow?.["repository"]);
  if (!repository || normalizedRepository(repository) !== normalizedRepository(expected.repository)) {
    addFailure(failures, "provenance_repository", "provenance");
  }
  if (workflow?.["path"] !== expected.workflowPath) {
    addFailure(failures, "provenance_workflow", "provenance");
  }
  if (workflow?.["ref"] !== expected.workflowRef) {
    addFailure(failures, "provenance_workflow_ref", "provenance");
  }
  const runDetails = objectValue(predicate?.["runDetails"]);
  const builderId = stringValue(objectValue(runDetails?.["builder"])?.["id"]) ?? "";
  if (builderId !== "https://github.com/actions/runner/github-hosted") {
    addFailure(failures, "provenance_builder", "provenance");
  }
  const resolvedDependencies = Array.isArray(buildDefinition?.["resolvedDependencies"])
    ? buildDefinition["resolvedDependencies"]
    : [];
  const expectedUri = `git+${normalizedRepository(expected.repository)}@${expected.workflowRef}`;
  const dependencyMatches = resolvedDependencies.some((value) => {
    const dependency = objectValue(value);
    return (
      dependency?.["uri"] === expectedUri &&
      objectValue(dependency["digest"])?.["gitCommit"] === expected.gitCommit
    );
  });
  if (!dependencyMatches) addFailure(failures, "provenance_source_commit", "provenance");
  return failures.sort(compareFailures);
}

function containedFilesystemPath(root: string, path: string): string | null {
  if (!path || isAbsolute(path) || path.includes("\\") || path.split("/").includes("..")) return null;
  const absolute = resolve(root, path);
  const relation = relative(resolve(root), absolute);
  return relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)
    ? null
    : absolute;
}

export function validateExtractedFilesystem(
  root: string,
  policy: ExtractedFilesystemPolicy,
): ReleaseFailure[] {
  if (policy.schemaVersion !== 1 || !Array.isArray(policy.requiredFiles)) {
    return [{code: "image_policy_invalid", path: "image-policy"}];
  }
  const normalizedRoot = realpathSync(resolve(root));
  const failures: ReleaseFailure[] = [];
  const executableFiles = new Set(policy.executableFiles ?? []);
  for (const path of [...policy.requiredFiles, ...executableFiles]) {
    const absolute = containedFilesystemPath(normalizedRoot, path);
    if (!absolute || !existsSync(absolute) || !lstatSync(absolute).isFile()) {
      addFailure(failures, "image_required_file_missing", path || "image-policy");
      continue;
    }
    if (relative(normalizedRoot, realpathSync(absolute)).startsWith(`..${sep}`)) {
      addFailure(failures, "image_path_escape", path);
    }
  }
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, {withFileTypes: true})) {
      const path = resolve(directory, entry.name);
      const relativePath = relative(normalizedRoot, path).split(sep).join("/");
      if (artifactContentFailures(relativePath, Buffer.from(relativePath, "utf8")).length > 0) {
        addFailure(failures, "image_sensitive_path", relativePath);
      }
      if (entry.isSymbolicLink()) {
        addFailure(failures, "image_symlink", relativePath);
        continue;
      }
      if (entry.isDirectory()) {
        visit(path);
        continue;
      }
      if (!entry.isFile()) {
        addFailure(failures, "image_entry_type", relativePath);
        continue;
      }
      const status = statSync(path);
      if ((status.mode & 0o022) !== 0 || (status.mode & 0o7000) !== 0) {
        addFailure(failures, "image_mode_unsafe", relativePath);
      }
      if (executableFiles.has(relativePath) && (status.mode & 0o111) === 0) {
        addFailure(failures, "image_executable_mode", relativePath);
      }
      if (/(?:^|\/)(?:\.env|\.npmrc|\.pypirc|\.commons)(?:\.|\/|$)/u.test(relativePath)) {
        addFailure(failures, "image_private_state_path", relativePath);
      }
      if (status.size > defaultArtifactLimits.maximumFileBytes) {
        addFailure(failures, "artifact_file_too_large", relativePath);
        continue;
      }
      let descriptor: number | undefined;
      try {
        descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
        const openedStatus = fstatSync(descriptor);
        if (!openedStatus.isFile() || openedStatus.dev !== status.dev || openedStatus.ino !== status.ino) {
          addFailure(failures, "image_file_changed_during_scan", relativePath);
          continue;
        }
        failures.push(...artifactContentFailures(relativePath, readFileSync(descriptor)));
      } catch {
        addFailure(failures, "image_file_unreadable", relativePath);
      } finally {
        if (descriptor !== undefined) closeSync(descriptor);
      }
    }
  };
  visit(normalizedRoot);
  return failures.sort(compareFailures);
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      "image-policy": {type: "string"},
      "image-root": {type: "string"},
      json: {type: "boolean", default: false},
      provenance: {type: "string"},
      root: {type: "string"},
      tag: {type: "string"},
      tarball: {type: "string"},
    },
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const source = validateReleaseSource(root, values.tag);
  const failures = [...source.failures];
  let tarball: TarballInspectionResult | undefined;
  if (values.tarball) {
    tarball = await inspectNpmTarball(root, values.tarball, source, values.tag !== undefined);
    failures.push(...tarball.failures);
  }
  if (values.provenance) {
    if (!tarball) addFailure(failures, "provenance_tarball_required", "provenance");
    else if (!values.tag) addFailure(failures, "provenance_tag_required", "provenance");
    else {
      let gitCommit = "invalid";
      try {
        gitCommit = git(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
      } catch {
        addFailure(failures, "provenance_git_state", "provenance");
      }
      failures.push(
        ...verifyProvenanceStatement(JSON.parse(readFileSync(values.provenance, "utf8")), {
          gitCommit,
          packageName: source.name,
          repository: canonicalRepository,
          sha256: tarball.sha256,
          version: source.version,
          workflowPath: releaseWorkflowPath,
          workflowRef: `refs/tags/${values.tag}`,
        }),
      );
    }
  }
  if (values["image-root"] || values["image-policy"]) {
    if (!values["image-root"] || !values["image-policy"]) {
      addFailure(failures, "image_root_and_policy_required", "image-policy");
    } else {
      const policy = JSON.parse(
        readFileSync(values["image-policy"], "utf8"),
      ) as ExtractedFilesystemPolicy;
      failures.push(...validateExtractedFilesystem(values["image-root"], policy));
    }
  }
  const result = {failures: failures.sort(compareFailures), source, ...(tarball ? {tarball} : {})};
  if (values.json) process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  else if (failures.length === 0) {
    process.stdout.write(`Release checks passed for ${source.name} ${source.version}.\n`);
  } else {
    for (const failure of failures.sort(compareFailures)) {
      process.stderr.write(`ERROR: ${JSON.stringify(failure.path)}: ${failure.code}\n`);
    }
  }
  if (failures.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
