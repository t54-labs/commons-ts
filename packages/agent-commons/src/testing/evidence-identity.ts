import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {lstatSync, readFileSync, type Stats} from "node:fs";
import {basename, dirname, relative, resolve, sep} from "node:path";

export interface RepositoryEvidence {
  clean: boolean;
  commit: string;
  lockfile_sha256: string;
  tree: string;
}

export interface FileEvidence {
  bytes: number;
  relative_path: string;
  sha256: string;
}

export interface ReleaseCandidateEvidence {
  bytes: number;
  checksum_manifest: "SHA256SUMS";
  identity_manifest: "RELEASE-CANDIDATE.json";
  name: string;
  package: string;
  sha256: string;
  source: {
    commit: string;
    lockfile_sha256: string;
    tree: string;
  };
}

export interface VerifiedReleaseCandidate {
  evidence: ReleaseCandidateEvidence;
  path: string;
}

function git(root: string, argv: readonly string[]): string {
  const result = spawnSync("git", ["-C", root, ...argv], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15_000,
  });
  if (result.error) throw new Error(`git ${argv.join(" ")} failed: ${result.error.message}`);
  if (result.status !== 0) {
    throw new Error(`git ${argv.join(" ")} failed (${String(result.status)}): ${result.stderr.trim()}`);
  }
  return result.stdout.trim();
}

function assertDigest(value: string, label: string): string {
  if (!/^[a-f0-9]{64}$/u.test(value)) throw new Error(`${label} is not a SHA-256 digest`);
  return value;
}

function assertGitObject(value: string, label: string): string {
  if (!/^[a-f0-9]{40,64}$/u.test(value)) throw new Error(`${label} is not a Git object ID`);
  return value;
}

function privateRegularFile(path: string, label: string): Stats {
  const status = lstatSync(path);
  if (status.isSymbolicLink() || !status.isFile()) throw new Error(`${label} must be a regular file`);
  if (status.nlink !== 1) throw new Error(`${label} must not be hard-linked`);
  if (status.size < 1) throw new Error(`${label} must not be empty`);
  return status;
}

export function sha256File(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

export function captureRepositoryEvidence(
  repositoryRoot: string,
  options: {requireClean?: boolean} = {},
): RepositoryEvidence {
  const root = resolve(repositoryRoot);
  const commit = assertGitObject(git(root, ["rev-parse", "HEAD"]), "repository commit");
  const tree = assertGitObject(git(root, ["rev-parse", "HEAD^{tree}"]), "repository tree");
  const clean = git(root, ["status", "--porcelain=v1", "--untracked-files=normal"]) === "";
  if ((options.requireClean ?? true) && !clean) {
    throw new Error("release evidence requires a clean committed worktree");
  }
  const lockfile = resolve(root, "package-lock.json");
  privateRegularFile(lockfile, "package-lock.json");
  return {
    clean,
    commit,
    lockfile_sha256: sha256File(lockfile),
    tree,
  };
}

export function captureFileEvidence(path: string, repositoryRoot: string): FileEvidence {
  const absolutePath = resolve(path);
  const root = resolve(repositoryRoot);
  const relation = relative(root, absolutePath);
  if (relation === "" || relation === ".." || relation.startsWith(`..${sep}`)) {
    throw new Error("evidence file must be contained by the repository");
  }
  const status = privateRegularFile(absolutePath, "evidence file");
  return {
    bytes: status.size,
    relative_path: relation.split(sep).join("/"),
    sha256: sha256File(absolutePath),
  };
}

export function verifyReleaseCandidate(path: string): VerifiedReleaseCandidate {
  const absolutePath = resolve(path);
  const name = basename(absolutePath);
  if (!/^agent-commons-[0-9A-Za-z][0-9A-Za-z.-]*\.tgz$/u.test(name)) {
    throw new Error("release candidate filename must identify an agent-commons npm tarball");
  }
  const status = privateRegularFile(absolutePath, "release candidate");
  const manifestPath = resolve(dirname(absolutePath), "SHA256SUMS");
  privateRegularFile(manifestPath, "release candidate checksum manifest");
  const manifestEntries = readFileSync(manifestPath, "utf8")
    .split(/\r?\n/u)
    .filter((line) => line.length > 0);
  if (manifestEntries.length !== 1) {
    throw new Error("SHA256SUMS must contain exactly one release candidate entry");
  }
  const match = /^([a-f0-9]{64})  ([^/\\]+)$/u.exec(manifestEntries[0] ?? "");
  if (!match || match[2] !== name) {
    throw new Error("SHA256SUMS does not identify the requested release candidate");
  }
  const expected = assertDigest(match[1] ?? "", "release candidate checksum");
  const actual = sha256File(absolutePath);
  if (actual !== expected) throw new Error("release candidate checksum does not match SHA256SUMS");
  const identityPath = resolve(dirname(absolutePath), "RELEASE-CANDIDATE.json");
  privateRegularFile(identityPath, "release candidate identity manifest");
  const identity = JSON.parse(readFileSync(identityPath, "utf8")) as unknown;
  if (typeof identity !== "object" || identity === null || Array.isArray(identity)) {
    throw new Error("release candidate identity manifest must be a JSON object");
  }
  const record = identity as Record<string, unknown>;
  const source = record["source"];
  const tarball = record["tarball"];
  if (
    record["schema_version"] !== 1 ||
    typeof record["package"] !== "string" ||
    !record["package"].startsWith("agent-commons@") ||
    typeof source !== "object" ||
    source === null ||
    Array.isArray(source) ||
    typeof tarball !== "object" ||
    tarball === null ||
    Array.isArray(tarball)
  ) {
    throw new Error("release candidate identity manifest has an invalid schema");
  }
  const sourceRecord = source as Record<string, unknown>;
  const tarballRecord = tarball as Record<string, unknown>;
  const sourceCommit = assertGitObject(String(sourceRecord["commit"] ?? ""), "candidate source commit");
  const sourceTree = assertGitObject(String(sourceRecord["tree"] ?? ""), "candidate source tree");
  const sourceLockfile = assertDigest(
    String(sourceRecord["lockfile_sha256"] ?? ""),
    "candidate lockfile checksum",
  );
  if (
    tarballRecord["name"] !== name ||
    tarballRecord["sha256"] !== actual ||
    tarballRecord["bytes"] !== status.size
  ) {
    throw new Error("release candidate identity manifest does not match the tarball");
  }
  return {
    evidence: {
      bytes: status.size,
      checksum_manifest: "SHA256SUMS",
      identity_manifest: "RELEASE-CANDIDATE.json",
      name,
      package: record["package"],
      sha256: actual,
      source: {
        commit: sourceCommit,
        lockfile_sha256: sourceLockfile,
        tree: sourceTree,
      },
    },
    path: absolutePath,
  };
}

export function assertReleaseCandidateMatchesRepository(
  candidate: ReleaseCandidateEvidence,
  repository: RepositoryEvidence,
): void {
  if (
    candidate.source.commit !== repository.commit ||
    candidate.source.tree !== repository.tree ||
    candidate.source.lockfile_sha256 !== repository.lockfile_sha256
  ) {
    throw new Error("release candidate was not built from the current committed repository state");
  }
}
