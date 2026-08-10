import {createHash, randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";

const MAXIMUM_CONSOLE_FILES = 10_000;
const MAXIMUM_CONSOLE_FILE_BYTES = 64 * 1024 * 1024;
const MAXIMUM_CONSOLE_TOTAL_BYTES = 256 * 1024 * 1024;

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function git(root, argv) {
  const result = spawnSync("git", ["-C", root, ...argv], {
    encoding: "utf8",
    maxBuffer: 4 * 1024 * 1024,
    timeout: 15_000,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`git ${argv.join(" ")} failed`);
  return result.stdout.trim();
}

function existingRealDirectory(path, label) {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    throw new Error(`${label} must be a real directory`);
  }
  return realpathSync(absolute);
}

function assertOutsideRepository(repositoryRoot, path) {
  const relation = relative(repositoryRoot, path);
  if (relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`))) {
    throw new Error("self-hosting output directory must remain outside the source repository");
  }
}

function repositoryIdentity(repositoryRoot) {
  const topLevel = realpathSync(git(repositoryRoot, ["rev-parse", "--show-toplevel"]));
  if (topLevel !== repositoryRoot) throw new Error("source root must be the Git worktree root");
  if (git(repositoryRoot, ["status", "--porcelain=v1", "--untracked-files=all"])) {
    throw new Error("source worktree must be clean and committed");
  }
  const commit = git(repositoryRoot, ["rev-parse", "HEAD"]);
  const tree = git(repositoryRoot, ["rev-parse", "HEAD^{tree}"]);
  const lockfile = join(repositoryRoot, "package-lock.json");
  const lockfileMetadata = lstatSync(lockfile);
  if (lockfileMetadata.isSymbolicLink() || !lockfileMetadata.isFile()) {
    throw new Error("source package-lock.json must be a regular file");
  }
  const identity = {commit, lockfile_sha256: sha256File(lockfile), tree};
  if (
    !/^[0-9a-f]{40,64}$/u.test(identity.commit)
    || !/^[0-9a-f]{40,64}$/u.test(identity.tree)
    || !/^[0-9a-f]{64}$/u.test(identity.lockfile_sha256)
  ) {
    throw new Error("source repository identity is invalid");
  }
  return identity;
}

function candidate(candidateDirectory) {
  const checksumPath = join(candidateDirectory, "SHA256SUMS");
  const checksum = readFileSync(checksumPath, "utf8");
  const match = /^([0-9a-f]{64})  (agent-commons-[A-Za-z0-9_.-]+\.tgz)\n?$/u.exec(checksum);
  if (!match) throw new Error("candidate SHA256SUMS must contain exactly one agent-commons tarball");
  const expected = match[1];
  const filename = match[2];
  if (!expected || !filename || basename(filename) !== filename) {
    throw new Error("candidate checksum entry is unsafe");
  }
  const path = join(candidateDirectory, filename);
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
    throw new Error("candidate tarball must be a non-empty regular file");
  }
  const actual = sha256File(path);
  if (actual !== expected) throw new Error("candidate tarball checksum does not match SHA256SUMS");
  const identityPath = join(candidateDirectory, "RELEASE-CANDIDATE.json");
  const identityMetadata = lstatSync(identityPath);
  if (identityMetadata.isSymbolicLink() || !identityMetadata.isFile()) {
    throw new Error("candidate RELEASE-CANDIDATE.json must be a regular file");
  }
  const identity = JSON.parse(readFileSync(identityPath, "utf8"));
  const source = identity?.source;
  const tarball = identity?.tarball;
  if (
    identity?.schema_version !== 1
    || typeof identity?.package !== "string"
    || !identity.package.startsWith("agent-commons@")
    || !source
    || typeof source !== "object"
    || !/^[0-9a-f]{40,64}$/u.test(source.commit ?? "")
    || !/^[0-9a-f]{40,64}$/u.test(source.tree ?? "")
    || !/^[0-9a-f]{64}$/u.test(source.lockfile_sha256 ?? "")
    || !tarball
    || typeof tarball !== "object"
    || tarball.name !== filename
    || tarball.sha256 !== actual
    || tarball.bytes !== metadata.size
  ) {
    throw new Error("candidate RELEASE-CANDIDATE.json does not match the tarball");
  }
  return {actual, filename, identity, identityPath, path, source};
}

function copyConsole(sourceRoot, destinationRoot) {
  const files = [];
  let totalBytes = 0;
  const visit = (sourceDirectory, destinationDirectory, prefix) => {
    mkdirSync(destinationDirectory, {mode: 0o755});
    for (const entry of readdirSync(sourceDirectory, {withFileTypes: true})) {
      const source = join(sourceDirectory, entry.name);
      const destination = join(destinationDirectory, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Console bundle contains a symlink: ${relativePath}`);
      if (entry.isDirectory()) {
        visit(source, destination, relativePath);
        continue;
      }
      if (!entry.isFile()) throw new Error(`Console bundle contains an unsupported entry: ${relativePath}`);
      const metadata = lstatSync(source);
      if (metadata.size > MAXIMUM_CONSOLE_FILE_BYTES) {
        throw new Error(`Console bundle file exceeds the size limit: ${relativePath}`);
      }
      totalBytes += metadata.size;
      if (totalBytes > MAXIMUM_CONSOLE_TOTAL_BYTES) throw new Error("Console bundle exceeds the size limit");
      if (files.length >= MAXIMUM_CONSOLE_FILES) throw new Error("Console bundle has too many files");
      copyFileSync(source, destination);
      chmodSync(destination, 0o644);
      files.push({path: relativePath, sha256: sha256File(destination), size_bytes: metadata.size});
    }
  };
  visit(sourceRoot, destinationRoot, "");
  if (!files.some((entry) => entry.path === "index.html")) {
    throw new Error("Console bundle is missing index.html");
  }
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

function copyBuildFile(source, destination, mode = 0o644) {
  const metadata = lstatSync(source);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`self-hosting build input is not a regular file: ${source}`);
  }
  copyFileSync(source, destination);
  chmodSync(destination, mode);
}

function main() {
  const {values} = parseArgs({
    options: {
      "candidate-dir": {type: "string"},
      "console-dist": {type: "string"},
      "output-dir": {type: "string"},
      "source-root": {type: "string"},
    },
    strict: true,
  });
  for (const required of ["candidate-dir", "console-dist", "output-dir"]) {
    if (!values[required]) throw new Error(`--${required} is required`);
  }
  const repositoryRoot = existingRealDirectory(
    values["source-root"] ?? resolve(fileURLToPath(new URL("../..", import.meta.url))),
    "source root",
  );
  const source = repositoryIdentity(repositoryRoot);
  const candidateDirectory = existingRealDirectory(values["candidate-dir"], "candidate directory");
  const consoleDirectory = existingRealDirectory(values["console-dist"], "Console bundle");
  const output = resolve(values["output-dir"]);
  assertOutsideRepository(repositoryRoot, output);
  mkdirSync(dirname(output), {recursive: true});
  try {
    lstatSync(output);
    throw new Error("self-hosting output directory already exists");
  } catch (error) {
    if (error instanceof Error && error.message === "self-hosting output directory already exists") {
      throw error;
    }
    if (!(error && typeof error === "object" && "code" in error && error.code === "ENOENT")) {
      throw error;
    }
  }

  const temporary = `${output}.tmp-${String(process.pid)}-${randomUUID()}`;
  mkdirSync(temporary, {mode: 0o700});
  try {
    const releaseCandidate = candidate(candidateDirectory);
    if (JSON.stringify(releaseCandidate.source) !== JSON.stringify(source)) {
      throw new Error("release candidate was not built from the selected source worktree");
    }
    copyBuildFile(releaseCandidate.path, join(temporary, "agent-commons.tgz"));
    copyBuildFile(
      releaseCandidate.identityPath,
      join(temporary, "RELEASE-CANDIDATE.json"),
    );
    writeFileSync(
      join(temporary, "SHA256SUMS"),
      `${releaseCandidate.actual}  agent-commons.tgz\n`,
      {mode: 0o644},
    );
    copyBuildFile(join(repositoryRoot, "deploy", "container", "Dockerfile"), join(temporary, "relay.Dockerfile"));
    copyBuildFile(
      join(repositoryRoot, "deploy", "container", "relay-entrypoint.sh"),
      join(temporary, "relay-entrypoint.sh"),
      0o755,
    );
    copyBuildFile(
      join(repositoryRoot, "deploy", "container", "sqlite-maintenance.mjs"),
      join(temporary, "sqlite-maintenance.mjs"),
    );
    copyBuildFile(join(repositoryRoot, "deploy", "console", "Dockerfile"), join(temporary, "console.Dockerfile"));
    copyBuildFile(
      join(repositoryRoot, "deploy", "console", "console-server.mjs"),
      join(temporary, "console-server.mjs"),
    );
    const consoleFiles = copyConsole(consoleDirectory, join(temporary, "console-dist"));
    const manifest = {
      format: "agent-commons-self-hosting-context",
      version: 2,
      source,
      package: {
        original_filename: releaseCandidate.filename,
        context_filename: "agent-commons.tgz",
        identity_manifest: "RELEASE-CANDIDATE.json",
        identity_manifest_sha256: sha256File(releaseCandidate.identityPath),
        identity: releaseCandidate.identity,
        sha256: releaseCandidate.actual,
      },
      console: {files: consoleFiles},
    };
    writeFileSync(
      join(temporary, "artifact-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      {mode: 0o644},
    );
    renameSync(temporary, output);
    process.stdout.write(
      `${JSON.stringify({ok: true, output, package_sha256: releaseCandidate.actual, console_files: consoleFiles.length})}\n`,
    );
  } catch (error) {
    rmSync(temporary, {recursive: true, force: true});
    throw error;
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`self-hosting context failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
