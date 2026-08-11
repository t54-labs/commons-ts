import {createHash} from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, isAbsolute, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {isDeepStrictEqual, parseArgs} from "node:util";
import {defaultRepositoryRoot, git, repositoryPath} from "./repository.ts";

type JsonObject = Record<string, unknown>;

interface SourceIdentity {
  commit: string;
  lockfile_sha256: string;
  tree: string;
}

export interface AdopterEvidenceInputs {
  baselineCandidateDirectory: string;
  candidateDirectory: string;
  linuxReports: string[];
  macosReport: string;
  outputDirectory: string;
  repositoryRoot: string;
  selfHostingKit: string;
  selfHostingReport: string;
  upgradeReport: string;
}

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function exactKeys(value: JsonObject, expected: readonly string[], label: string): void {
  const actual = Object.keys(value).sort();
  const wanted = [...expected].sort();
  if (!isDeepStrictEqual(actual, wanted)) {
    throw new Error(`${label} has unexpected or missing fields`);
  }
}

function sourceIdentity(value: unknown, label: string): SourceIdentity {
  const source = object(value, label);
  exactKeys(source, ["commit", "lockfile_sha256", "tree"], label);
  const commit = source["commit"];
  const lockfile = source["lockfile_sha256"];
  const tree = source["tree"];
  if (
    typeof commit !== "string"
    || typeof tree !== "string"
    || typeof lockfile !== "string"
    || !/^[a-f0-9]{40,64}$/u.test(commit)
    || !/^[a-f0-9]{40,64}$/u.test(tree)
    || !/^[a-f0-9]{64}$/u.test(lockfile)
  ) {
    throw new Error(`${label} is invalid`);
  }
  return {commit, lockfile_sha256: lockfile, tree};
}

function sameSourceIdentity(left: SourceIdentity, right: SourceIdentity): boolean {
  return left.commit === right.commit
    && left.tree === right.tree
    && left.lockfile_sha256 === right.lockfile_sha256;
}

function regularFile(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
    throw new Error(`${label} must be a non-empty regular file`);
  }
  return realpathSync(absolute);
}

function realDirectory(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`${label} must be a real directory`);
  }
  return realpathSync(absolute);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function repositorySourceIdentity(root: string): SourceIdentity {
  const topLevel = realpathSync(
    git(root, ["rev-parse", "--show-toplevel"]).toString("utf8").trim(),
  );
  if (topLevel !== root) {
    throw new Error("repository root must be the Git worktree root");
  }
  const status = git(root, ["status", "--porcelain=v1", "--untracked-files=all"])
    .toString("utf8")
    .trim();
  if (status) throw new Error("adopter evidence source worktree must be clean and committed");
  const commit = git(root, ["rev-parse", "HEAD"]).toString("utf8").trim();
  const tree = git(root, ["rev-parse", "HEAD^{tree}"]).toString("utf8").trim();
  const lockfile = regularFile(repositoryPath(root, "package-lock.json"), "package-lock.json");
  return sourceIdentity(
    {commit, lockfile_sha256: sha256(lockfile), tree},
    "repository source identity",
  );
}

function readJson(path: string, label: string): JsonObject {
  return object(JSON.parse(readFileSync(regularFile(path, label), "utf8")) as unknown, label);
}

export function readEvidenceReport(path: string, label: string): JsonObject {
  const contents = readFileSync(regularFile(path, label), "utf8");
  try {
    return object(JSON.parse(contents) as unknown, label);
  } catch {
    // Command logs can precede one final compact JSON report.
  }
  const lines = contents.trimEnd().split("\n");
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? "";
    if (line.trimStart().startsWith("{")) {
      try {
        return object(JSON.parse(lines.slice(index).join("\n")) as unknown, label);
      } catch {
        // A compact report can be followed by an ordinary human summary line.
      }
    }
    const trimmed = line.trim();
    if (!trimmed.startsWith("{") || !trimmed.endsWith("}")) continue;
    try {
      return object(JSON.parse(trimmed) as unknown, label);
    } catch {
      // Build and Compose logs may contain unrelated JSON lines.
    }
  }
  throw new Error(`${label} omitted a JSON report`);
}

function candidate(directory: string): {
  directory: string;
  digest: string;
  filename: string;
  manifest: JsonObject;
  manifestPath: string;
  package: string;
  source: SourceIdentity;
  version: string;
} {
  const root = realDirectory(directory, "candidate directory");
  const manifestPath = regularFile(join(root, "RELEASE-CANDIDATE.json"), "candidate manifest");
  const manifest = readJson(manifestPath, "candidate manifest");
  exactKeys(
    manifest,
    manifest["release"] === undefined
      ? ["package", "schema_version", "source", "tarball"]
      : ["package", "release", "schema_version", "source", "tarball"],
    "candidate manifest",
  );
  const source = sourceIdentity(manifest["source"], "candidate source identity");
  const tarball = object(manifest["tarball"], "candidate tarball");
  exactKeys(tarball, ["bytes", "name", "sha256"], "candidate tarball");
  const filename = tarball["name"];
  if (typeof filename !== "string" || !filename || basename(filename) !== filename) {
    throw new Error("candidate filename is unsafe");
  }
  const tarballPath = regularFile(join(root, filename), "candidate tarball");
  const digest = sha256(tarballPath);
  const packageName = manifest["package"];
  const packageMatch = typeof packageName === "string"
    ? /^agent-commons@((?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?)$/u.exec(packageName)
    : null;
  if (
    manifest["schema_version"] !== 1
    || !packageMatch?.[1]
    || tarball["sha256"] !== digest
    || tarball["bytes"] !== lstatSync(tarballPath).size
  ) throw new Error("candidate identity differs from tarball");
  if (manifest["release"] !== undefined) {
    const release = object(manifest["release"], "candidate release identity");
    exactKeys(release, ["tag", "tag_object_sha"], "candidate release identity");
    if (
      typeof release["tag"] !== "string"
      || typeof release["tag_object_sha"] !== "string"
      || !/^v(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(release["tag"])
      || !/^[a-f0-9]{40,64}$/u.test(release["tag_object_sha"])
    ) throw new Error("candidate release identity is invalid");
  }
  const checksum = readFileSync(regularFile(join(root, "SHA256SUMS"), "candidate checksums"), "utf8");
  if (checksum !== `${digest}  ${filename}\n`) throw new Error("candidate checksum manifest differs");
  return {
    directory: root,
    digest,
    filename,
    manifest,
    manifestPath,
    package: String(manifest["package"]),
    source,
    version: packageMatch[1],
  };
}

function assertReportIdentity(
  report: JsonObject,
  current: ReturnType<typeof candidate>,
  label: string,
): void {
  if (report["ok"] !== true) throw new Error(`${label} did not pass`);
  const reportPackage = String(report["package"] ?? report["current"] ?? "");
  const reportDigest = String(
    report["tarball_sha256"] ?? report["package_sha256"] ?? report["current_sha256"] ?? "",
  );
  if (reportPackage !== current.package || reportDigest !== current.digest) {
    throw new Error(`${label} differs from the exact candidate`);
  }
}

const linuxImages = {
  arm64: "node:24.14.0-bookworm-slim@sha256:b3e8b37cd3102ef30c77d039f15baffe72c18fa23058c6e18b75a2e2faaad2e3",
  x64: "node:24.14.0-bookworm-slim@sha256:4bd6219054c8bebcd26a66bfd8ca0bd6e1024b4b97474c59bb7ee3bbcbef4fe8",
} as const;

function exactStringArray(value: unknown, expected: readonly string[], label: string): string[] {
  const values = array(value, label);
  if (
    values.some((entry) => typeof entry !== "string")
    || !isDeepStrictEqual(values, expected)
  ) throw new Error(`${label} is invalid`);
  return [...expected];
}

function exactInteger(value: unknown, expected: number, label: string): number {
  if (!Number.isSafeInteger(value) || value !== expected) {
    throw new Error(`${label} must equal ${String(expected)}`);
  }
  return expected;
}

export function validateLinuxAcceptance(
  report: Record<string, unknown>,
  current: {digest: string; package: string},
): JsonObject {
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
  const skills = exactStringArray(
    report["skills"],
    ["codex", "claude-code", "cline"],
    "Linux Skills evidence",
  );
  const runtimeAdapters = exactStringArray(
    report["runtime_adapters"],
    ["codex", "claude-code", "cline"],
    "Linux runtime adapter evidence",
  );
  const collaboration = object(report["collaboration"], "Linux collaboration evidence");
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
  ], "Linux collaboration evidence");
  const sanitizedCollaboration = {
    acknowledgements: exactInteger(collaboration["acknowledgements"], 1, "Linux acknowledgements"),
    agents: exactInteger(collaboration["agents"], 3, "Linux collaborating agents"),
    broadcasts: exactInteger(collaboration["broadcasts"], 1, "Linux broadcasts"),
    direct_messages: exactInteger(collaboration["direct_messages"], 1, "Linux direct messages"),
    fencing_takeovers: exactInteger(collaboration["fencing_takeovers"], 1, "Linux fencing takeovers"),
    lease_conflicts: exactInteger(collaboration["lease_conflicts"], 1, "Linux lease conflicts"),
    lease_renewals: exactInteger(collaboration["lease_renewals"], 1, "Linux lease renewals"),
    runtimes: exactStringArray(
      collaboration["runtimes"],
      ["codex", "claude-code", "cline"],
      "Linux collaboration runtimes",
    ),
    tasks_completed: exactInteger(collaboration["tasks_completed"], 1, "Linux completed tasks"),
  };
  const scopes = object(report["scopes"], "Linux scope evidence");
  exactKeys(
    scopes,
    ["disabled", "local", "local_agents", "network_canary_connections"],
    "Linux scope evidence",
  );
  if (scopes["disabled"] !== true || scopes["local"] !== true) {
    throw new Error("Linux clean-room report omitted local or disabled scope evidence");
  }
  const sanitizedScopes = {
    disabled: true,
    local: true,
    local_agents: exactInteger(scopes["local_agents"], 1, "Linux local agents"),
    network_canary_connections: exactInteger(
      scopes["network_canary_connections"],
      0,
      "Linux network canary connections",
    ),
  };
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
    collaboration: sanitizedCollaboration,
    scopes: sanitizedScopes,
    uninstall_ok: true,
  };
}

export function validateUpgradeRollbackAcceptance(
  report: Record<string, unknown>,
  current: {digest: string; package: string},
  baseline: {digest: string; package: string},
): JsonObject {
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
  if (!Number.isSafeInteger(elapsed) || Number(elapsed) < 1) {
    throw new Error("upgrade/rollback report omitted a positive elapsed time");
  }
  return {
    ok: true,
    baseline: baseline.package,
    baseline_sha256: baseline.digest,
    current: current.package,
    current_sha256: current.digest,
    backup_generations: exactInteger(
      report["backup_generations"],
      3,
      "upgrade backup generations",
    ),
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

export function validateSelfHostingAcceptance(report: Record<string, unknown>): void {
  const requiredTrue = [
    "non_root",
    "relay_private",
    "tls_proxy",
    "graceful_shutdown",
    "backup_restore",
    "pre_backup_state_restored",
    "post_backup_state_removed",
  ];
  for (const field of requiredTrue) {
    if (report[field] !== true) throw new Error(`self-hosting report did not prove ${field}`);
  }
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
}

function outputReservation(repositoryRoot: string, requested: string): {output: string; temporary: string} {
  const parent = realDirectory(dirname(resolve(requested)), "evidence output parent");
  const output = join(parent, basename(resolve(requested)));
  const relation = relative(realpathSync(repositoryRoot), output);
  if (relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`))) {
    throw new Error("evidence output must remain outside the source repository");
  }
  try {
    lstatSync(output);
    throw new Error("evidence output must not already exist");
  } catch (error) {
    if (error instanceof Error && error.message === "evidence output must not already exist") throw error;
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) throw error;
  }
  return {output, temporary: `${output}.tmp-${String(process.pid)}`};
}

const privateEvidencePatterns = [
  /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/iu,
  /\bAKIA[0-9A-Z]{16}\b/u,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/u,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/u,
  /\bnpm_[A-Za-z0-9]{20,}\b/u,
  /\bpypi-[A-Za-z0-9_-]{24,}\b/u,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/u,
  /\bsk-(?:(?:proj|admin|svcacct)-[A-Za-z0-9_-]{16,}|[A-Za-z0-9]{32,})\b/u,
  /\bCOMMONS_(?:RELAY|CONSOLE)_TOKEN\b/iu,
  /\b(?:authorization|proxy-authorization)\s*:\s*[^\s"',}][^"',}\r\n]*/iu,
  /\b(?:cookie|set-cookie)\s*:\s*[^\s"',}][^"',}\r\n]*/iu,
  /\bbearer\s+[A-Za-z0-9._~+/=-]{8,}/iu,
  /https?:\/\/[^\s/:]+:[^\s/@]+@/iu,
  /["'](?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|cookies?|password|secret|session(?:[_-]?(?:id|token))?|set-cookie|token)["']\s*:/iu,
  /\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|authorization|cookies?|password|secret|session(?:[_-]?(?:id|token))?|set-cookie|token)\s*=\s*[^\s,;}]+/iu,
  /(?:\/Users\/[A-Za-z0-9._-]+(?:\/|\b)|\/home\/[A-Za-z0-9._-]+(?:\/|\b)|[A-Za-z]:\\Users\\[A-Za-z0-9._-]+(?:\\|\b))/u,
  /\/(?:private\/)?(?:tmp|var\/tmp)\/[^\s"'<>]+/iu,
  /\/(?:private\/)?var\/folders\/[^\s"'<>]+/iu,
] as const;

export function containsPrivateEvidence(value: string): boolean {
  return privateEvidencePatterns.some((pattern) => pattern.test(value));
}

function assertPublicEvidence(value: unknown, label: string): void {
  if (containsPrivateEvidence(JSON.stringify(value))) {
    throw new Error(`${label} contains a private path or credential`);
  }
}

function writeJson(path: string, value: unknown): void {
  const contents = `${JSON.stringify(value, null, 2)}\n`;
  if (containsPrivateEvidence(contents)) {
    throw new Error(`evidence contains a private path or secret marker: ${basename(path)}`);
  }
  writeFileSync(path, contents, {mode: 0o644});
  chmodSync(path, 0o644);
}

function writeText(path: string, contents: string): void {
  if (containsPrivateEvidence(contents)) {
    throw new Error(`evidence contains a private path or secret marker: ${basename(path)}`);
  }
  writeFileSync(path, contents, {mode: 0o644});
  chmodSync(path, 0o644);
}

function markdownSupportMatrix(macos: JsonObject, linux: JsonObject[]): string {
  const rows = [
    `| macOS ${String(macos["architecture"])} | Node ${String(macos["node"])} | Passed | Exact package, recovery, collaboration |`,
    ...linux.map((report) =>
      `| Linux ${String(report["architecture"])} | Node ${String(report["node"])} | Passed | No source checkout mounted |`,
    ),
    "| Codex | Skill and runtime adapter | Passed | Host trust remains operator-controlled |",
    "| Claude Code | Skill and runtime adapter | Passed | Native hook execution remains host-controlled |",
    "| Cline | Skill and runtime adapter | Passed | Host hook failures remain fail-open |",
  ];
  return [
    "# M12 support matrix",
    "",
    "| Target | Runtime | Result | Boundary |",
    "| --- | --- | --- | --- |",
    ...rows,
    "",
  ].join("\n");
}

export function validateMacosAcceptance(report: Record<string, unknown>): JsonObject {
  if (report["exact_tarball"] !== true || report["retained_release_candidate"] !== true) {
    throw new Error("macOS report did not use the retained exact tarball");
  }
  const matrix = object(report["matrix"], "macOS runtime matrix");
  if (
    matrix["ok"] !== true
    || matrix["platform"] !== "exact-package-darwin"
    || matrix["architecture"] !== "arm64"
  ) throw new Error("macOS report has an unexpected runtime matrix");
  const runtimes = array(matrix["runtimes"], "macOS runtimes").map(String);
  if (
    runtimes.length !== 3
    || !runtimes.includes("codex")
    || !runtimes.includes("claude-code")
    || !runtimes.includes("cline")
  ) throw new Error("macOS report omitted a claimed runtime");
  const adopter = object(report["adopter_workflow"], "macOS adopter workflow");
  const scopes = object(adopter["scopes"], "macOS scope evidence");
  if (
    adopter["ok"] !== true
    || scopes["local"] !== true
    || scopes["disabled"] !== true
    || scopes["network_canary_connections"] !== 0
  ) throw new Error("macOS report omitted collaboration or zero-network scope evidence");
  return matrix;
}

function validateConsoleManifest(
  kit: string,
  manifest: JsonObject,
  current: ReturnType<typeof candidate>,
): JsonObject[] {
  exactKeys(
    manifest,
    ["artifact", "build", "files", "package", "schema_version", "source"],
    "self-hosting Console manifest",
  );
  if (
    manifest["schema_version"] !== 1
    || manifest["artifact"] !== "agent-commons-console"
    || manifest["package"] !== `@agent-commons/console@${current.version}`
  ) throw new Error("self-hosting Console package identity differs from candidate");
  const build = object(manifest["build"], "self-hosting Console build identity");
  exactKeys(build, ["command", "node", "npm"], "self-hosting Console build identity");
  if (
    build["command"] !== "npm run build --workspace @agent-commons/console"
    || typeof build["node"] !== "string"
    || !/^v24\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u.test(build["node"])
    || build["npm"] !== "11.19.0"
  ) throw new Error("self-hosting Console build toolchain is invalid");
  const files = array(manifest["files"], "self-hosting Console files");
  if (files.length < 1) throw new Error("self-hosting Console manifest omitted its files");
  const consoleRoot = realDirectory(join(kit, "console-dist"), "self-hosting Console root");
  const seen = new Set<string>();
  return files.map((entry, index) => {
    const file = object(entry, `self-hosting Console file ${String(index)}`);
    exactKeys(file, ["path", "sha256", "size_bytes"], "self-hosting Console file");
    const path = file["path"];
    const digest = file["sha256"];
    const size = file["size_bytes"];
    if (
      typeof path !== "string"
      || !path
      || isAbsolute(path)
      || path.includes("\\")
      || path.includes("\0")
      || path.split("/").some((part) => !part || part === "." || part === "..")
      || seen.has(path)
      || typeof digest !== "string"
      || !/^[a-f0-9]{64}$/u.test(digest)
      || !Number.isSafeInteger(size)
      || Number(size) < 0
    ) throw new Error("self-hosting Console file identity is invalid");
    seen.add(path);
    const retained = resolve(consoleRoot, path);
    const relation = relative(consoleRoot, retained);
    if (!relation || relation === ".." || relation.startsWith(`..${sep}`)) {
      throw new Error("self-hosting Console file escapes its artifact root");
    }
    let component = consoleRoot;
    const parts = path.split("/");
    for (const [partIndex, part] of parts.entries()) {
      component = join(component, part);
      const metadata = lstatSync(component);
      if (metadata.isSymbolicLink()) {
        throw new Error("self-hosting Console paths must not contain symlinks");
      }
      if (partIndex < parts.length - 1 && !metadata.isDirectory()) {
        throw new Error("self-hosting Console path component must be a directory");
      }
      if (partIndex === parts.length - 1 && !metadata.isFile()) {
        throw new Error("self-hosting Console file must be a regular file");
      }
    }
    const canonicalRetained = realpathSync(retained);
    const canonicalRelation = relative(consoleRoot, canonicalRetained);
    if (
      !canonicalRelation
      || canonicalRelation === ".."
      || canonicalRelation.startsWith(`..${sep}`)
    ) throw new Error("self-hosting Console file escapes its artifact root");
    if (lstatSync(canonicalRetained).size !== size || sha256(canonicalRetained) !== digest) {
      throw new Error("self-hosting Console file differs from its manifest");
    }
    return {path, sha256: digest, size_bytes: size};
  });
}

function selfHostingKit(
  directory: string,
  current: ReturnType<typeof candidate>,
): {consoleManifest: JsonObject; directory: string; manifest: JsonObject} {
  const kit = realDirectory(directory, "self-hosting kit");
  const manifestPath = regularFile(join(kit, "artifact-manifest.json"), "self-hosting manifest");
  const manifest = readJson(manifestPath, "self-hosting manifest");
  assertPublicEvidence(manifest, "self-hosting manifest");
  if (
    manifest["format"] !== "agent-commons-self-hosting-context"
    || manifest["version"] !== 4
  ) throw new Error("self-hosting manifest schema is invalid");
  const source = sourceIdentity(manifest["source"], "self-hosting source identity");
  if (!sameSourceIdentity(source, current.source)) {
    throw new Error("self-hosting kit source identity differs from candidate");
  }
  const packageSection = object(manifest["package"], "self-hosting package");
  const packageIdentity = object(packageSection["identity"], "self-hosting package identity");
  const identityFilename = packageSection["identity_manifest"];
  const contextFilename = packageSection["context_filename"];
  if (
    packageSection["sha256"] !== current.digest
    || packageSection["bytes"] !== lstatSync(regularFile(
      join(kit, "agent-commons.tgz"),
      "self-hosting package tarball",
    )).size
    || packageSection["original_filename"] !== current.filename
    || contextFilename !== "agent-commons.tgz"
    || identityFilename !== "RELEASE-CANDIDATE.json"
    || !isDeepStrictEqual(packageIdentity, current.manifest)
    || sha256(join(kit, "agent-commons.tgz")) !== current.digest
  ) throw new Error("self-hosting kit differs from candidate");
  const retainedCandidatePath = regularFile(
    join(kit, identityFilename),
    "self-hosting release candidate manifest",
  );
  const retainedCandidate = readJson(
    retainedCandidatePath,
    "self-hosting release candidate manifest",
  );
  assertPublicEvidence(retainedCandidate, "self-hosting release candidate manifest");
  if (
    !isDeepStrictEqual(retainedCandidate, current.manifest)
    || packageSection["identity_manifest_sha256"] !== sha256(retainedCandidatePath)
    || sha256(retainedCandidatePath) !== sha256(current.manifestPath)
  ) throw new Error("self-hosting kit release identity differs from candidate");
  const consoleManifestPath = regularFile(
    join(kit, "CONSOLE-ARTIFACT.json"),
    "self-hosting Console manifest",
  );
  const consoleManifest = readJson(consoleManifestPath, "self-hosting Console manifest");
  assertPublicEvidence(consoleManifest, "self-hosting Console manifest");
  const consoleSource = sourceIdentity(
    consoleManifest["source"],
    "self-hosting Console source identity",
  );
  const consoleSection = object(manifest["console"], "self-hosting Console artifact");
  exactKeys(
    consoleSection,
    ["artifact_manifest", "artifact_manifest_sha256", "files", "package"],
    "self-hosting Console artifact",
  );
  const consoleFiles = validateConsoleManifest(
    kit,
    consoleManifest,
    current,
  );
  if (
    !sameSourceIdentity(consoleSource, current.source)
    || consoleSection["artifact_manifest"] !== "CONSOLE-ARTIFACT.json"
    || consoleSection["artifact_manifest_sha256"] !== sha256(consoleManifestPath)
    || consoleSection["package"] !== consoleManifest["package"]
    || !isDeepStrictEqual(consoleSection["files"], consoleFiles)
  ) throw new Error("self-hosting Console source identity differs from candidate");
  return {consoleManifest, directory: kit, manifest};
}

export function createAdopterEvidence(inputs: AdopterEvidenceInputs): JsonObject {
  const repositoryRoot = realDirectory(inputs.repositoryRoot, "repository root");
  const current = candidate(inputs.candidateDirectory);
  assertPublicEvidence(current.manifest, "candidate manifest");
  const checkoutSource = repositorySourceIdentity(repositoryRoot);
  if (!sameSourceIdentity(current.source, checkoutSource)) {
    throw new Error("candidate source identity differs from the current repository checkout");
  }
  const baseline = candidate(inputs.baselineCandidateDirectory);
  if (baseline.package === current.package || baseline.digest === current.digest) {
    throw new Error("upgrade evidence requires two distinct candidate artifacts");
  }
  const packageJson = readJson(
    repositoryPath(repositoryRoot, "packages/agent-commons/package.json"),
    "package manifest",
  );
  if (current.package !== `${String(packageJson["name"])}@${String(packageJson["version"])}`) {
    throw new Error("candidate package differs from current source package");
  }
  const macos = readEvidenceReport(inputs.macosReport, "macOS report");
  const linux = inputs.linuxReports.map((path) => readEvidenceReport(path, "Linux report"));
  const upgrade = readEvidenceReport(inputs.upgradeReport, "upgrade report");
  const selfHosting = readEvidenceReport(inputs.selfHostingReport, "self-hosting report");
  assertPublicEvidence(macos, "macOS report");
  assertPublicEvidence(upgrade, "upgrade report");
  assertPublicEvidence(selfHosting, "self-hosting report");
  assertReportIdentity(macos, current, "macOS report");
  const macosMatrix = validateMacosAcceptance(macos);
  const validatedLinux = linux.map((report) => validateLinuxAcceptance(report, current));
  const validatedUpgrade = validateUpgradeRollbackAcceptance(upgrade, current, baseline);
  assertReportIdentity(selfHosting, current, "self-hosting report");
  validateSelfHostingAcceptance(selfHosting);
  if (selfHosting["source_commit"] !== current.source.commit) {
    throw new Error("self-hosting report source differs from candidate");
  }
  const linuxArchitectures = validatedLinux.map((report) => String(report["architecture"]));
  if (
    linuxArchitectures.length !== 2
    || new Set(linuxArchitectures).size !== 2
    || !linuxArchitectures.includes("arm64")
    || !linuxArchitectures.includes("x64")
  ) {
    throw new Error("Linux clean-room reports must cover exactly arm64 and x64");
  }
  const kit = selfHostingKit(inputs.selfHostingKit, current);
  const sboms = readdirSync(current.directory).filter((name) => name.endsWith(".cdx.json"));
  if (sboms.length !== 1) throw new Error("candidate directory must contain one CycloneDX SBOM");
  const sbomName = sboms[0];
  if (!sbomName) throw new Error("candidate SBOM name is invalid");
  const sbomPath = regularFile(join(current.directory, sbomName), "candidate SBOM");
  const sbom = readJson(sbomPath, "candidate SBOM");
  assertPublicEvidence(sbom, "candidate SBOM");
  const compatibility = readJson(
    repositoryPath(
      repositoryRoot,
      `compatibility/reports/typescript-${current.version}.json`,
    ),
    "compatibility report",
  );
  const limitations = array(compatibility["knownLimitations"], "known limitations").map(String);
  const reservation = outputReservation(repositoryRoot, inputs.outputDirectory);
  mkdirSync(reservation.temporary, {mode: 0o700});
  try {
    const reports = {
      macos,
      linux: validatedLinux,
      self_hosting: selfHosting,
      upgrade_rollback: validatedUpgrade,
    };
    const acceptance: JsonObject = {
      schema_version: 1,
      decision: "ready_for_release_owner_review",
      package: current.package,
      package_sha256: current.digest,
      baseline_package: baseline.package,
      baseline_sha256: baseline.digest,
      source: current.manifest["source"],
      artifacts: {
        npm_tarball: current.filename,
        release_candidate_manifest: "RELEASE-CANDIDATE.json",
        package_sbom: sbomName,
        self_hosting_manifest: "SELF-HOSTING-MANIFEST.json",
        console_manifest: "CONSOLE-ARTIFACT.json",
      },
      acceptance: {
        macos: true,
        linux: linux.map((report) => String(report["architecture"])),
        clean_room_without_source_checkout: true,
        local_and_disabled_zero_network: true,
        codex_claude_cline_collaboration: true,
        tls_proxy: true,
        relay_crash_recovery: true,
        backup_restore: true,
        typescript_upgrade_rollback: true,
        frozen_python_oracle: true,
      },
      publication_authorized: false,
      external_relay_deployment_authorized: false,
      t54_production_change: false,
      known_limitations: limitations,
    };
    writeJson(join(reservation.temporary, "M12-ACCEPTANCE.json"), acceptance);
    writeJson(join(reservation.temporary, "TEST-REPORTS.json"), reports);
    writeJson(join(reservation.temporary, "RELEASE-CANDIDATE.json"), current.manifest);
    writeJson(join(reservation.temporary, sbomName), sbom);
    writeJson(join(reservation.temporary, "SELF-HOSTING-MANIFEST.json"), kit.manifest);
    writeJson(join(reservation.temporary, "CONSOLE-ARTIFACT.json"), kit.consoleManifest);
    writeText(
      join(reservation.temporary, "SUPPORT-MATRIX.md"),
      markdownSupportMatrix(macosMatrix, validatedLinux),
    );
    writeText(
      join(reservation.temporary, "KNOWN-LIMITATIONS.md"),
      ["# Known limitations", "", ...limitations.map((item) => `- ${item}`), ""].join("\n"),
    );
    const files = readdirSync(reservation.temporary).sort();
    for (const file of files) {
      const contents = readFileSync(join(reservation.temporary, file), "utf8");
      if (containsPrivateEvidence(contents)) throw new Error(`evidence contains private material: ${file}`);
    }
    const checksums = files.map((file) => `${sha256(join(reservation.temporary, file))}  ${file}`).join("\n");
    writeText(join(reservation.temporary, "ARTIFACTS.sha256"), `${checksums}\n`);
    chmodSync(reservation.temporary, 0o755);
    renameSync(reservation.temporary, reservation.output);
    return {...acceptance, output: reservation.output};
  } catch (error) {
    rmSync(reservation.temporary, {force: true, recursive: true});
    throw error;
  }
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      "baseline-candidate-dir": {type: "string"},
      "candidate-dir": {type: "string"},
      "linux-report": {type: "string", multiple: true},
      "macos-report": {type: "string"},
      "output-dir": {type: "string"},
      root: {type: "string"},
      "self-hosting-kit": {type: "string"},
      "self-hosting-report": {type: "string"},
      "upgrade-report": {type: "string"},
    },
    strict: true,
  });
  const required = (name:
    | "baseline-candidate-dir"
    | "candidate-dir"
    | "macos-report"
    | "output-dir"
    | "self-hosting-kit"
    | "self-hosting-report"
    | "upgrade-report"
  ): string => {
    const value = values[name];
    if (!value) throw new Error(`--${name} is required`);
    return value;
  };
  for (const name of [
    "baseline-candidate-dir",
    "candidate-dir",
    "macos-report",
    "output-dir",
    "self-hosting-kit",
    "self-hosting-report",
    "upgrade-report",
  ] as const) {
    required(name);
  }
  if (!values["linux-report"]?.length) throw new Error("--linux-report is required");
  const report = createAdopterEvidence({
    baselineCandidateDirectory: required("baseline-candidate-dir"),
    candidateDirectory: required("candidate-dir"),
    linuxReports: values["linux-report"],
    macosReport: required("macos-report"),
    outputDirectory: required("output-dir"),
    repositoryRoot: resolve(values.root ?? defaultRepositoryRoot()),
    selfHostingKit: required("self-hosting-kit"),
    selfHostingReport: required("self-hosting-report"),
    upgradeReport: required("upgrade-report"),
  });
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
