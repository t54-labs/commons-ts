import {createHash} from "node:crypto";
import {lstatSync, readFileSync, realpathSync} from "node:fs";
import {basename, join, resolve} from "node:path";
import {object, exactKeys, type JsonObject} from "./adopter-evidence-json.ts";
import {git, repositoryPath} from "./repository.ts";

export interface SourceIdentity {
  commit: string;
  lockfile_sha256: string;
  tree: string;
}

export interface CandidateEvidence {
  directory: string;
  digest: string;
  filename: string;
  manifest: JsonObject;
  manifestPath: string;
  package: string;
  source: SourceIdentity;
  version: string;
}

export function sourceIdentity(value: unknown, label: string): SourceIdentity {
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

export function sameSourceIdentity(left: SourceIdentity, right: SourceIdentity): boolean {
  return left.commit === right.commit
    && left.tree === right.tree
    && left.lockfile_sha256 === right.lockfile_sha256;
}

export function regularFile(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
    throw new Error(`${label} must be a non-empty regular file`);
  }
  return realpathSync(absolute);
}

export function realDirectory(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`${label} must be a real directory`);
  }
  return realpathSync(absolute);
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function repositorySourceIdentity(root: string): SourceIdentity {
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
    {commit, lockfile_sha256: sha256File(lockfile), tree},
    "repository source identity",
  );
}

export function readJson(path: string, label: string): JsonObject {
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

export function candidate(directory: string): CandidateEvidence {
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
  const digest = sha256File(tarballPath);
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
    package: packageName as string,
    source,
    version: packageMatch[1],
  };
}

export function assertReportIdentity(
  report: JsonObject,
  current: Pick<CandidateEvidence, "digest" | "package">,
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
