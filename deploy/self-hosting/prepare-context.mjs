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
import {gunzipSync} from "node:zlib";

const MAXIMUM_CONSOLE_FILES = 10_000;
const MAXIMUM_CONSOLE_FILE_BYTES = 64 * 1024 * 1024;
const MAXIMUM_CONSOLE_TOTAL_BYTES = 256 * 1024 * 1024;
const MAXIMUM_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
const MAXIMUM_PACKAGE_TAR_BYTES = 512 * 1024 * 1024;
const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";

function sha256File(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function sha512FileIntegrity(path) {
  return `sha512-${createHash("sha512").update(readFileSync(path)).digest("base64")}`;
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

function tarString(header, offset, length) {
  const zero = header.indexOf(0, offset);
  const end = zero >= offset && zero < offset + length ? zero : offset + length;
  return header.subarray(offset, end).toString("utf8");
}

function tarOctal(header, offset, length, label) {
  const raw = tarString(header, offset, length).trim().replace(/\0+$/u, "").trim();
  if (!/^[0-7]+$/u.test(raw)) throw new Error(`candidate tarball has an invalid ${label}`);
  const value = Number.parseInt(raw, 8);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`candidate tarball has an unsafe ${label}`);
  }
  return value;
}

function verifyTarHeader(header) {
  const expected = tarOctal(header, 148, 8, "header checksum");
  let actual = 0;
  for (let index = 0; index < header.length; index += 1) {
    actual += index >= 148 && index < 156 ? 0x20 : header[index];
  }
  if (actual !== expected) throw new Error("candidate tarball has an invalid header checksum");
}

function dependencyMap(value, label) {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`candidate package ${label} must be an object`);
  }
  const result = {};
  for (const [name, version] of Object.entries(value)) {
    if (!name || typeof version !== "string" || !version) {
      throw new Error(`candidate package ${label} contains an invalid dependency`);
    }
    result[name] = version;
  }
  return result;
}

function npmPackageManifest(path) {
  let archive;
  try {
    archive = gunzipSync(readFileSync(path), {maxOutputLength: MAXIMUM_PACKAGE_TAR_BYTES});
  } catch {
    throw new Error("candidate tarball is not a bounded npm gzip archive");
  }
  let packageJson;
  for (let offset = 0; offset + 512 <= archive.length;) {
    const header = archive.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    verifyTarHeader(header);
    const name = tarString(header, 0, 100);
    const prefix = tarString(header, 345, 155);
    const pathName = prefix ? `${prefix}/${name}` : name;
    const size = tarOctal(header, 124, 12, "entry size");
    const type = String.fromCharCode(header[156] ?? 0);
    const dataOffset = offset + 512;
    const dataEnd = dataOffset + size;
    if (dataEnd > archive.length) throw new Error("candidate tarball entry exceeds the archive");
    if (pathName === "package/package.json") {
      if (packageJson !== undefined || (type !== "\0" && type !== "0")) {
        throw new Error("candidate tarball has an invalid package manifest entry");
      }
      if (size < 1 || size > MAXIMUM_PACKAGE_MANIFEST_BYTES) {
        throw new Error("candidate package manifest exceeds the size limit");
      }
      packageJson = archive.subarray(dataOffset, dataEnd).toString("utf8");
    }
    offset = dataOffset + Math.ceil(size / 512) * 512;
  }
  if (packageJson === undefined) throw new Error("candidate tarball is missing package/package.json");
  let manifest;
  try {
    manifest = JSON.parse(packageJson);
  } catch {
    throw new Error("candidate package manifest is not valid JSON");
  }
  if (
    !manifest
    || typeof manifest !== "object"
    || Array.isArray(manifest)
    || manifest.name !== "agent-commons"
    || typeof manifest.version !== "string"
    || !manifest.version
  ) {
    throw new Error("candidate package manifest has an invalid identity");
  }
  return {
    ...manifest,
    dependencies: dependencyMap(manifest.dependencies, "dependencies"),
    optionalDependencies: dependencyMap(manifest.optionalDependencies, "optionalDependencies"),
    peerDependencies: dependencyMap(manifest.peerDependencies, "peerDependencies"),
  };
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
  const packageManifest = npmPackageManifest(path);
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
    || identity?.package !== `${packageManifest.name}@${packageManifest.version}`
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
  return {
    actual,
    filename,
    identity,
    identityPath,
    integrity: sha512FileIntegrity(path),
    packageManifest,
    path,
    source,
  };
}

function sameJson(left, right) {
  return JSON.stringify(left ?? {}) === JSON.stringify(right ?? {});
}

function resolvedDependencyKey(packages, requester, dependency) {
  let current = requester;
  while (current) {
    const candidate = `${current}/node_modules/${dependency}`;
    if (packages[candidate]) return candidate;
    const nested = current.lastIndexOf("/node_modules/");
    if (nested < 0) break;
    current = current.slice(0, nested);
  }
  const root = `node_modules/${dependency}`;
  return packages[root] ? root : undefined;
}

function dependencyRequests(entry) {
  const requests = new Map();
  for (const name of Object.keys(dependencyMap(entry.dependencies, "lock dependencies"))) {
    requests.set(name, true);
  }
  for (const name of Object.keys(dependencyMap(entry.optionalDependencies, "lock optionalDependencies"))) {
    requests.set(name, false);
  }
  const peerMetadata = entry.peerDependenciesMeta && typeof entry.peerDependenciesMeta === "object"
    ? entry.peerDependenciesMeta
    : {};
  for (const name of Object.keys(dependencyMap(entry.peerDependencies, "lock peerDependencies"))) {
    const metadata = peerMetadata[name];
    requests.set(name, !(metadata && typeof metadata === "object" && metadata.optional === true));
  }
  return requests;
}

function assertRegistryDependency(key, entry) {
  if (!entry || typeof entry !== "object" || Array.isArray(entry) || entry.link === true) {
    throw new Error(`Relay dependency closure contains an invalid entry: ${key}`);
  }
  if (entry.dev === true) throw new Error(`Relay dependency closure contains a dev-only entry: ${key}`);
  if (entry.hasInstallScript === true) {
    throw new Error(`Relay dependency closure requires an uncontrolled install script: ${key}`);
  }
  if (typeof entry.version !== "string" || !entry.version) {
    throw new Error(`Relay dependency closure is missing a version: ${key}`);
  }
  if (typeof entry.resolved !== "string" || typeof entry.integrity !== "string") {
    throw new Error(`Relay dependency closure is missing registry integrity: ${key}`);
  }
  let resolved;
  try {
    resolved = new URL(entry.resolved);
  } catch {
    throw new Error(`Relay dependency closure has an invalid registry URL: ${key}`);
  }
  if (
    resolved.origin !== NPM_REGISTRY_ORIGIN
    || resolved.username
    || resolved.password
    || resolved.search
    || resolved.hash
  ) {
    throw new Error(`Relay dependency closure uses an unapproved registry URL: ${key}`);
  }
  const digest = /^sha512-([A-Za-z0-9+/]+={0,2})$/u.exec(entry.integrity);
  if (!digest || Buffer.from(digest[1], "base64").length !== 64) {
    throw new Error(`Relay dependency closure has an invalid SHA-512 integrity: ${key}`);
  }
}

function relayInstallFiles(repositoryRoot, releaseCandidate) {
  let lock;
  try {
    lock = JSON.parse(readFileSync(join(repositoryRoot, "package-lock.json"), "utf8"));
  } catch {
    throw new Error("source package-lock.json is not valid JSON");
  }
  const packages = lock?.packages;
  const sourcePackage = packages?.["packages/agent-commons"];
  if (lock?.lockfileVersion !== 3 || !packages || typeof packages !== "object" || !sourcePackage) {
    throw new Error("source package-lock.json does not contain the Agent Commons workspace package");
  }
  const manifest = releaseCandidate.packageManifest;
  if (
    sourcePackage.version !== manifest.version
    || !sameJson(sourcePackage.dependencies, manifest.dependencies)
    || !sameJson(sourcePackage.optionalDependencies, manifest.optionalDependencies)
    || !sameJson(sourcePackage.peerDependencies, manifest.peerDependencies)
  ) {
    throw new Error("candidate package dependency metadata differs from the selected source lockfile");
  }

  const selected = {};
  const pending = [];
  for (const [name, required] of dependencyRequests(manifest)) {
    const key = resolvedDependencyKey(packages, "packages/agent-commons", name);
    if (!key && required) throw new Error(`Relay dependency closure is missing ${name}`);
    if (key) pending.push(key);
  }
  while (pending.length > 0) {
    const key = pending.pop();
    if (!key || selected[key]) continue;
    const entry = packages[key];
    assertRegistryDependency(key, entry);
    selected[key] = entry;
    for (const [name, required] of dependencyRequests(entry)) {
      const dependencyKey = resolvedDependencyKey(packages, key, name);
      if (!dependencyKey && required) {
        throw new Error(`Relay dependency closure is missing ${name} required by ${key}`);
      }
      if (dependencyKey && !selected[dependencyKey]) pending.push(dependencyKey);
    }
  }

  const packageJson = {
    name: "agent-commons-relay-image",
    version: manifest.version,
    private: true,
    dependencies: {"agent-commons": "file:agent-commons.tgz"},
  };
  const packageEntry = {
    version: manifest.version,
    resolved: "file:agent-commons.tgz",
    integrity: releaseCandidate.integrity,
    ...(typeof manifest.license === "string" ? {license: manifest.license} : {}),
    dependencies: manifest.dependencies,
    ...(Object.keys(manifest.optionalDependencies).length > 0
      ? {optionalDependencies: manifest.optionalDependencies}
      : {}),
    ...(Object.keys(manifest.peerDependencies).length > 0
      ? {peerDependencies: manifest.peerDependencies}
      : {}),
    ...(manifest.peerDependenciesMeta && typeof manifest.peerDependenciesMeta === "object"
      ? {peerDependenciesMeta: manifest.peerDependenciesMeta}
      : {}),
    ...(manifest.bin && typeof manifest.bin === "object" ? {bin: manifest.bin} : {}),
    ...(manifest.engines && typeof manifest.engines === "object" ? {engines: manifest.engines} : {}),
  };
  const ordered = Object.fromEntries(
    Object.entries(selected).sort(([left], [right]) => left.localeCompare(right)),
  );
  const packageLock = {
    name: packageJson.name,
    version: packageJson.version,
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": packageJson,
      "node_modules/agent-commons": packageEntry,
      ...ordered,
    },
  };
  const packageJsonText = `${JSON.stringify(packageJson, null, 2)}\n`;
  const packageLockText = `${JSON.stringify(packageLock, null, 2)}\n`;
  return {
    dependency_count: Object.keys(ordered).length,
    package_json: packageJsonText,
    package_lock: packageLockText,
    package_lock_sha256: createHash("sha256").update(packageLockText).digest("hex"),
  };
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
    const relayInstall = relayInstallFiles(repositoryRoot, releaseCandidate);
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
    writeFileSync(join(temporary, "relay-package.json"), relayInstall.package_json, {mode: 0o644});
    writeFileSync(join(temporary, "relay-package-lock.json"), relayInstall.package_lock, {mode: 0o644});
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
      version: 3,
      source,
      package: {
        original_filename: releaseCandidate.filename,
        context_filename: "agent-commons.tgz",
        identity_manifest: "RELEASE-CANDIDATE.json",
        identity_manifest_sha256: sha256File(releaseCandidate.identityPath),
        identity: releaseCandidate.identity,
        sha256: releaseCandidate.actual,
      },
      relay_install: {
        dependency_count: relayInstall.dependency_count,
        package_json: "relay-package.json",
        package_lock: "relay-package-lock.json",
        package_lock_sha256: relayInstall.package_lock_sha256,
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
      `${JSON.stringify({
        ok: true,
        output,
        package_sha256: releaseCandidate.actual,
        relay_dependencies: relayInstall.dependency_count,
        console_files: consoleFiles.length,
      })}\n`,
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
