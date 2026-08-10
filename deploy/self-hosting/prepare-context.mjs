import {createHash, randomUUID} from "node:crypto";
import {spawnSync} from "node:child_process";
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join, relative, resolve, sep} from "node:path";
import {tmpdir} from "node:os";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {gunzipSync} from "node:zlib";

const MAXIMUM_CONSOLE_FILES = 10_000;
const MAXIMUM_CONSOLE_FILE_BYTES = 64 * 1024 * 1024;
const MAXIMUM_CONSOLE_TOTAL_BYTES = 256 * 1024 * 1024;
const MAXIMUM_PACKAGE_MANIFEST_BYTES = 1024 * 1024;
const MAXIMUM_PACKAGE_TAR_BYTES = 512 * 1024 * 1024;
const NPM_REGISTRY_ORIGIN = "https://registry.npmjs.org";
const CONSOLE_ARTIFACT_MANIFEST = "CONSOLE-ARTIFACT.json";
const SOURCE_REPOSITORY_URL = "https://github.com/t54-labs/commons-ts";
const DOCKERFILE_SOURCE_TOKEN = "__COMMONS_SOURCE_URL__";
const DOCKERFILE_REVISION_TOKEN = "__COMMONS_SOURCE_REVISION__";
const DOCKERFILE_VERSION_TOKEN = "__COMMONS_PACKAGE_VERSION__";
const BUILD_CONTEXT_VERIFIER = `import {createHash} from "node:crypto";
import {lstatSync, readFileSync} from "node:fs";
import {relative, resolve, sep} from "node:path";

const root = resolve(process.cwd());
const mode = process.argv[2];
const requestedRevision = process.argv[3];
const requestedVersion = process.argv[4];
const requestedSource = process.argv[5];
const consoleDirectory = process.argv[6] ?? "console-dist";
if (!new Set(["kit", "relay", "console"]).has(mode)) throw new Error("invalid artifact verification mode");
if (!new Set(["console", "console-dist"]).has(consoleDirectory)) {
  throw new Error("invalid Console context directory");
}

function object(value, label) {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " is invalid");
  return value;
}

function safePath(path) {
  if (typeof path !== "string" || !path || path.includes("\\\\")) throw new Error("manifest path is invalid");
  const absolute = resolve(root, path);
  const relation = relative(root, absolute);
  if (relation === "" || relation === ".." || relation.startsWith(".." + sep)) {
    throw new Error("manifest path escapes the build context");
  }
  return absolute;
}

function digest(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function verifyFile(entry) {
  const value = object(entry, "file manifest");
  const path = safePath(value.path);
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error("manifest file is not regular: " + value.path);
  if (metadata.size !== value.size_bytes || digest(path) !== value.sha256) {
    throw new Error("manifest file digest differs: " + value.path);
  }
}

const manifest = object(JSON.parse(readFileSync(safePath("artifact-manifest.json"), "utf8")), "artifact manifest");
if (manifest.format !== "agent-commons-self-hosting-context" || manifest.version !== 4) {
  throw new Error("artifact manifest schema is invalid");
}
const source = object(manifest.source, "source identity");
const packageSection = object(manifest.package, "package manifest");
const packageIdentity = object(packageSection.identity, "release candidate identity");
const packageMatch = /^agent-commons@(.+)$/u.exec(packageIdentity.package);
if (!packageMatch) throw new Error("release candidate package identity is invalid");
const expectedRevision = mode === "kit" ? source.commit : requestedRevision;
const expectedVersion = mode === "kit" ? packageMatch[1] : requestedVersion;
const expectedSource = mode === "kit" ? manifest.source_repository : requestedSource;
if (
  source.commit !== expectedRevision
  || packageIdentity.package !== "agent-commons@" + expectedVersion
  || manifest.source_repository !== expectedSource
) {
  throw new Error("image labels differ from the retained source identity");
}
verifyFile(object(manifest.provenance, "provenance").release_candidate);
verifyFile(object(manifest.provenance, "provenance").console_artifact);
verifyFile(object(manifest.build_context, "build context").verifier);

const releaseCandidate = object(JSON.parse(readFileSync(safePath("RELEASE-CANDIDATE.json"), "utf8")), "release candidate");
if (JSON.stringify(releaseCandidate) !== JSON.stringify(packageIdentity)) {
  throw new Error("release candidate source identity differs from the context manifest");
}
const consoleArtifact = object(JSON.parse(readFileSync(safePath("CONSOLE-ARTIFACT.json"), "utf8")), "Console artifact");
if (
  JSON.stringify(consoleArtifact.source) !== JSON.stringify(source)
  || consoleArtifact.package !== manifest.console.package
  || JSON.stringify(consoleArtifact.files) !== JSON.stringify(manifest.console.files)
) {
  throw new Error("Console artifact source identity differs from the context manifest");
}

for (const input of manifest.build_inputs) {
  if (input.images.includes(mode)) verifyFile({path: input.context_path, sha256: input.sha256, size_bytes: input.size_bytes});
}
if (mode === "kit") {
  for (const input of manifest.operator_files) {
    verifyFile({path: input.context_path, sha256: input.sha256, size_bytes: input.size_bytes});
  }
} else if (mode === "relay") {
  verifyFile({path: packageSection.context_filename, sha256: packageSection.sha256, size_bytes: packageSection.bytes});
  const install = object(manifest.relay_install, "Relay install manifest");
  verifyFile({path: install.package_json, sha256: install.package_json_sha256, size_bytes: install.package_json_bytes});
  verifyFile({path: install.package_lock, sha256: install.package_lock_sha256, size_bytes: install.package_lock_bytes});
} else if (mode === "console") {
  for (const entry of manifest.console.files) verifyFile({...entry, path: consoleDirectory + "/" + entry.path});
}
process.stdout.write(JSON.stringify({ok: true, mode, revision: expectedRevision, version: expectedVersion}) + "\\n");
`;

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
  const relation = relative(realpathSync(repositoryRoot), path);
  if (relation === "" || (relation !== ".." && !relation.startsWith(`..${sep}`))) {
    throw new Error("self-hosting output directory must remain outside the source repository");
  }
}

function reserveOutput(repositoryRoot, requestedOutput) {
  const requested = resolve(requestedOutput);
  const requestedParent = dirname(requested);
  let requestedParentMetadata;
  try {
    requestedParentMetadata = lstatSync(requestedParent);
  } catch {
    throw new Error("self-hosting output parent must already exist as a real directory");
  }
  if (requestedParentMetadata.isSymbolicLink() || !requestedParentMetadata.isDirectory()) {
    throw new Error("self-hosting output parent must already exist as a real directory");
  }
  const parent = realpathSync(requestedParent);
  const output = join(parent, basename(requested));
  assertOutsideRepository(repositoryRoot, output);
  const directoryFlags = constants.O_RDONLY
    | (constants.O_DIRECTORY ?? 0)
    | (constants.O_NOFOLLOW ?? 0);
  const descriptor = openSync(parent, directoryFlags);
  const reservation = {
    descriptor,
    output,
    parent,
    repositoryRoot: realpathSync(repositoryRoot),
  };
  try {
    assertOutputParentIdentity(reservation);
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
    return reservation;
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

function assertOutputParentIdentity(reservation) {
  const descriptorMetadata = fstatSync(reservation.descriptor);
  let pathMetadata;
  let currentRealPath;
  try {
    pathMetadata = lstatSync(reservation.parent);
    currentRealPath = realpathSync(reservation.parent);
  } catch {
    throw new Error("self-hosting output parent changed during preparation");
  }
  if (
    !descriptorMetadata.isDirectory()
    || pathMetadata.isSymbolicLink()
    || !pathMetadata.isDirectory()
    || descriptorMetadata.dev !== pathMetadata.dev
    || descriptorMetadata.ino !== pathMetadata.ino
    || currentRealPath !== reservation.parent
  ) {
    throw new Error("self-hosting output parent changed during preparation");
  }
  assertOutsideRepository(reservation.repositoryRoot, join(currentRealPath, basename(reservation.output)));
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

function inspectConsole(sourceRoot, excludeArtifactManifest = false) {
  const files = [];
  let totalBytes = 0;
  const visit = (sourceDirectory, prefix) => {
    for (const entry of readdirSync(sourceDirectory, {withFileTypes: true})
      .sort((left, right) => left.name.localeCompare(right.name))) {
      if (!prefix && excludeArtifactManifest && entry.name === CONSOLE_ARTIFACT_MANIFEST) continue;
      const source = join(sourceDirectory, entry.name);
      const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) throw new Error(`Console bundle contains a symlink: ${relativePath}`);
      if (entry.isDirectory()) {
        visit(source, relativePath);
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
      files.push({path: relativePath, sha256: sha256File(source), size_bytes: metadata.size});
    }
  };
  visit(sourceRoot, "");
  if (!files.some((entry) => entry.path === "index.html")) {
    throw new Error("Console bundle is missing index.html");
  }
  return files;
}

function copyConsole(sourceRoot, destinationRoot, files) {
  mkdirSync(destinationRoot, {mode: 0o755, recursive: true});
  for (const entry of files) {
    if (
      typeof entry?.path !== "string"
      || !entry.path
      || entry.path.includes("\\")
      || resolve(destinationRoot, entry.path) === destinationRoot
      || relative(destinationRoot, resolve(destinationRoot, entry.path)) === ".."
      || relative(destinationRoot, resolve(destinationRoot, entry.path)).startsWith(`..${sep}`)
    ) {
      throw new Error("Console artifact contains an unsafe file path");
    }
    const source = resolve(sourceRoot, entry.path);
    const metadata = lstatSync(source);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error(`Console artifact file is not regular: ${entry.path}`);
    }
    if (metadata.size !== entry.size_bytes || sha256File(source) !== entry.sha256) {
      throw new Error(`Console artifact file differs from its manifest: ${entry.path}`);
    }
    const destination = resolve(destinationRoot, entry.path);
    mkdirSync(dirname(destination), {recursive: true, mode: 0o755});
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
    chmodSync(destination, 0o644);
    if (sha256File(destination) !== entry.sha256) {
      throw new Error(`Console artifact changed while copying: ${entry.path}`);
    }
  }
}

function readJsonManifest(path, label) {
  const metadata = lstatSync(path);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1 || metadata.size > 4 * 1024 * 1024) {
    throw new Error(`${label} must be a bounded regular file`);
  }
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw new Error(`${label} is not valid JSON`);
  }
}

function preparedConsoleArtifact(root, source, version) {
  const manifestPath = join(root, CONSOLE_ARTIFACT_MANIFEST);
  const manifest = readJsonManifest(manifestPath, "Console artifact manifest");
  const files = inspectConsole(root, true);
  if (
    manifest?.schema_version !== 1
    || manifest?.artifact !== "agent-commons-console"
    || manifest?.package !== `@agent-commons/console@${version}`
    || JSON.stringify(manifest?.source) !== JSON.stringify(source)
    || !manifest?.build
    || typeof manifest.build !== "object"
    || manifest.build.command !== "npm run build --workspace @agent-commons/console"
    || typeof manifest.build.node !== "string"
    || typeof manifest.build.npm !== "string"
    || !Array.isArray(manifest?.files)
    || JSON.stringify(manifest.files) !== JSON.stringify(files)
  ) {
    throw new Error("Console artifact manifest does not match the selected source and bytes");
  }
  return {files, manifest, manifestPath, manifestSha256: sha256File(manifestPath)};
}

function copyTrackedSource(repositoryRoot, destinationRoot) {
  mkdirSync(destinationRoot, {mode: 0o700});
  const tracked = git(repositoryRoot, ["ls-files", "-z"]);
  for (const path of tracked.split("\0").filter(Boolean)) {
    if (path.startsWith("/") || path.includes("\\") || path === ".." || path.startsWith("../")) {
      throw new Error("source repository contains an unsafe tracked path");
    }
    const source = resolve(repositoryRoot, path);
    const metadata = lstatSync(source);
    if (metadata.isSymbolicLink() || !metadata.isFile()) {
      throw new Error(`source repository contains a non-file build input: ${path}`);
    }
    const destination = resolve(destinationRoot, path);
    mkdirSync(dirname(destination), {recursive: true});
    copyFileSync(source, destination, constants.COPYFILE_EXCL);
    chmodSync(destination, metadata.mode & 0o777);
  }
}

function isolatedBuildEnvironment(root) {
  const home = join(root, "home");
  const temporary = join(root, "tmp");
  mkdirSync(home, {mode: 0o700});
  mkdirSync(temporary, {mode: 0o700});
  const userConfig = join(home, "empty-user.npmrc");
  const globalConfig = join(home, "empty-global.npmrc");
  writeFileSync(userConfig, "", {mode: 0o600});
  writeFileSync(globalConfig, "", {mode: 0o600});
  const environment = {
    CI: "true",
    HOME: home,
    PATH: process.env.PATH ?? "",
    TMPDIR: temporary,
    npm_config_audit: "false",
    npm_config_cache: join(home, "npm-cache"),
    npm_config_fund: "false",
    npm_config_globalconfig: globalConfig,
    npm_config_userconfig: userConfig,
  };
  for (const name of ["LANG", "LC_ALL", "LC_CTYPE", "TZ"]) {
    if (process.env[name] !== undefined) environment[name] = process.env[name];
  }
  return environment;
}

function npmCommand() {
  const npmExecPath = process.env.npm_execpath;
  if (npmExecPath) {
    const path = realpathSync(npmExecPath);
    const metadata = lstatSync(path);
    if (metadata.isSymbolicLink() || !metadata.isFile()) throw new Error("npm_execpath must be a regular file");
    return {command: process.execPath, prefix: [path]};
  }
  return {command: "npm", prefix: []};
}

function runNpm(root, argv, environment, timeout = 300_000) {
  const executable = npmCommand();
  const result = spawnSync(executable.command, [...executable.prefix, ...argv], {
    cwd: root,
    encoding: "utf8",
    env: environment,
    killSignal: "SIGKILL",
    maxBuffer: 32 * 1024 * 1024,
    timeout,
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`isolated Console npm command failed: npm ${argv.join(" ")}`);
  }
  return result.stdout.trim();
}

function reproducibleConsoleBuild(repositoryRoot) {
  if (process.versions.node.split(".")[0] !== "24") {
    throw new Error("Console artifact preparation requires Node.js 24");
  }
  const rootPackage = readJsonManifest(join(repositoryRoot, "package.json"), "root package manifest");
  const expectedNpm = /^npm@(\d+\.\d+\.\d+)$/u.exec(rootPackage?.packageManager ?? "")?.[1];
  if (!expectedNpm) throw new Error("root package manifest must pin an exact npm version");
  const buildRoot = mkdtempSync(join(tmpdir(), "commons-console-rebuild-"));
  try {
    const source = join(buildRoot, "source");
    copyTrackedSource(repositoryRoot, source);
    const environment = isolatedBuildEnvironment(buildRoot);
    const observedNpm = runNpm(source, ["--version"], environment, 15_000);
    if (observedNpm !== expectedNpm) {
      throw new Error(`Console artifact preparation requires npm ${expectedNpm}`);
    }
    runNpm(source, ["ci", "--ignore-scripts", "--no-audit", "--no-fund"], environment);
    runNpm(source, ["run", "build", "--workspace", "@agent-commons/console"], environment);
    const directory = existingRealDirectory(join(source, "apps", "console", "dist"), "rebuilt Console bundle");
    return {buildRoot, directory, npmVersion: observedNpm};
  } catch (error) {
    rmSync(buildRoot, {recursive: true, force: true});
    throw error;
  }
}

function prepareConsole(repositoryRoot, source, consoleDirectory, requestedOutput) {
  const reservation = reserveOutput(repositoryRoot, requestedOutput);
  const output = reservation.output;
  let rebuilt;
  try {
    const providedFiles = inspectConsole(consoleDirectory);
    rebuilt = reproducibleConsoleBuild(repositoryRoot);
    const rebuiltFiles = inspectConsole(rebuilt.directory);
    if (JSON.stringify(providedFiles) !== JSON.stringify(rebuiltFiles)) {
      throw new Error("provided Console bundle differs from the reproducible source build");
    }
    const consolePackage = readJsonManifest(
      join(repositoryRoot, "apps", "console", "package.json"),
      "Console package manifest",
    );
    if (
      consolePackage?.name !== "@agent-commons/console"
      || typeof consolePackage?.version !== "string"
      || !consolePackage.version
    ) {
      throw new Error("Console package manifest has an invalid identity");
    }
    const temporary = `${output}.tmp-${String(process.pid)}-${randomUUID()}`;
    assertOutputParentIdentity(reservation);
    mkdirSync(temporary, {mode: 0o700});
    try {
      copyConsole(consoleDirectory, temporary, providedFiles);
      const manifest = {
        schema_version: 1,
        artifact: "agent-commons-console",
        package: `${consolePackage.name}@${consolePackage.version}`,
        source,
        build: {
          command: "npm run build --workspace @agent-commons/console",
          node: process.version,
          npm: rebuilt.npmVersion,
        },
        files: providedFiles,
      };
      writeFileSync(
        join(temporary, CONSOLE_ARTIFACT_MANIFEST),
        `${JSON.stringify(manifest, null, 2)}\n`,
        {mode: 0o444},
      );
      assertOutputParentIdentity(reservation);
      renameSync(temporary, output);
      assertOutputParentIdentity(reservation);
    } catch (error) {
      rmSync(temporary, {recursive: true, force: true});
      throw error;
    }
    process.stdout.write(`${JSON.stringify({
      ok: true,
      artifact: "agent-commons-console",
      files: providedFiles.length,
      output,
      source,
    })}\n`);
  } finally {
    if (rebuilt) rmSync(rebuilt.buildRoot, {recursive: true, force: true});
    closeSync(reservation.descriptor);
  }
}

function copyBuildFile(source, destination, mode = 0o644) {
  const metadata = lstatSync(source);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`self-hosting build input is not a regular file: ${source}`);
  }
  copyFileSync(source, destination);
  chmodSync(destination, mode);
}

function fileManifest(path, contextPath, sourcePath, images) {
  const metadata = lstatSync(path);
  return {
    context_path: contextPath,
    images,
    sha256: sha256File(path),
    size_bytes: metadata.size,
    source_path: sourcePath,
  };
}

function copyBuildInput(repositoryRoot, temporary, sourcePath, contextPath, images, mode = 0o644) {
  const source = join(repositoryRoot, sourcePath);
  const destination = join(temporary, contextPath);
  copyBuildFile(source, destination, mode);
  return fileManifest(destination, contextPath, sourcePath, images);
}

function copyDockerfile(repositoryRoot, temporary, sourcePath, contextPath, images, source, version) {
  const templatePath = join(repositoryRoot, sourcePath);
  const metadata = lstatSync(templatePath);
  if (metadata.isSymbolicLink() || !metadata.isFile()) {
    throw new Error(`self-hosting Dockerfile template is not a regular file: ${sourcePath}`);
  }
  let contents = readFileSync(templatePath, "utf8");
  for (const [token, value] of [
    [DOCKERFILE_SOURCE_TOKEN, SOURCE_REPOSITORY_URL],
    [DOCKERFILE_REVISION_TOKEN, source.commit],
    [DOCKERFILE_VERSION_TOKEN, version],
  ]) {
    if (contents.split(token).length !== 2) {
      throw new Error(`self-hosting Dockerfile template must contain exactly one ${token}`);
    }
    contents = contents.replace(token, value);
  }
  const destination = join(temporary, contextPath);
  writeFileSync(destination, contents, {mode: 0o644});
  return fileManifest(destination, contextPath, sourcePath, images);
}

function main() {
  const {values} = parseArgs({
    options: {
      "candidate-dir": {type: "string"},
      "console-dist": {type: "string"},
      "output-dir": {type: "string"},
      "prepare-console": {type: "boolean", default: false},
      "source-root": {type: "string"},
    },
    strict: true,
  });
  for (const required of ["console-dist", "output-dir"]) {
    if (!values[required]) throw new Error(`--${required} is required`);
  }
  const repositoryRoot = existingRealDirectory(
    values["source-root"] ?? resolve(fileURLToPath(new URL("../..", import.meta.url))),
    "source root",
  );
  const source = repositoryIdentity(repositoryRoot);
  const consoleDirectory = existingRealDirectory(
    values["console-dist"],
    values["prepare-console"] ? "Console bundle" : "prepared Console artifact",
  );
  const requestedOutput = resolve(values["output-dir"]);
  if (values["prepare-console"]) {
    if (values["candidate-dir"]) throw new Error("--candidate-dir is not accepted with --prepare-console");
    prepareConsole(repositoryRoot, source, consoleDirectory, requestedOutput);
    return;
  }
  if (!values["candidate-dir"]) throw new Error("--candidate-dir is required");
  const candidateDirectory = existingRealDirectory(values["candidate-dir"], "candidate directory");
  const reservation = reserveOutput(repositoryRoot, requestedOutput);
  const output = reservation.output;

  const temporary = `${output}.tmp-${String(process.pid)}-${randomUUID()}`;
  try {
    assertOutputParentIdentity(reservation);
    mkdirSync(temporary, {mode: 0o700});
    const releaseCandidate = candidate(candidateDirectory);
    if (JSON.stringify(releaseCandidate.source) !== JSON.stringify(source)) {
      throw new Error("release candidate was not built from the selected source worktree");
    }
    const consoleArtifact = preparedConsoleArtifact(
      consoleDirectory,
      source,
      releaseCandidate.packageManifest.version,
    );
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
    copyBuildFile(consoleArtifact.manifestPath, join(temporary, CONSOLE_ARTIFACT_MANIFEST));
    writeFileSync(join(temporary, "verify-build-context.mjs"), BUILD_CONTEXT_VERIFIER, {mode: 0o444});
    const buildInputs = [
      copyDockerfile(
        repositoryRoot,
        temporary,
        "deploy/container/Dockerfile",
        "relay.Dockerfile",
        ["relay"],
        source,
        releaseCandidate.packageManifest.version,
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/container/relay-entrypoint.sh",
        "relay-entrypoint.sh",
        ["relay"],
        0o755,
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/container/sqlite-maintenance.mjs",
        "sqlite-maintenance.mjs",
        ["relay"],
      ),
      copyDockerfile(
        repositoryRoot,
        temporary,
        "deploy/console/Dockerfile",
        "console.Dockerfile",
        ["console"],
        source,
        releaseCandidate.packageManifest.version,
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/console/console-server.mjs",
        "console-server.mjs",
        ["console"],
      ),
    ];
    const operatorFiles = [
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/self-hosting/compose.yaml",
        "compose.yaml",
        [],
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/self-hosting/preflight.mjs",
        "preflight.mjs",
        [],
        0o755,
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/self-hosting/smoke.sh",
        "smoke.sh",
        [],
        0o755,
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/self-hosting/tls-smoke-proxy.mjs",
        "tls-smoke-proxy.mjs",
        [],
        0o755,
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/self-hosting/.env.example",
        ".env.example",
        [],
      ),
      copyBuildInput(
        repositoryRoot,
        temporary,
        "deploy/self-hosting/README.md",
        "README.md",
        [],
      ),
    ];
    copyConsole(
      consoleDirectory,
      join(temporary, "console-dist"),
      consoleArtifact.files,
    );
    const relayPackageJson = join(temporary, "relay-package.json");
    const relayPackageLock = join(temporary, "relay-package-lock.json");
    const verifier = join(temporary, "verify-build-context.mjs");
    const releaseManifest = join(temporary, "RELEASE-CANDIDATE.json");
    const consoleManifest = join(temporary, CONSOLE_ARTIFACT_MANIFEST);
    const manifest = {
      format: "agent-commons-self-hosting-context",
      version: 4,
      source,
      source_repository: SOURCE_REPOSITORY_URL,
      package: {
        bytes: lstatSync(join(temporary, "agent-commons.tgz")).size,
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
        package_json_bytes: lstatSync(relayPackageJson).size,
        package_json_sha256: sha256File(relayPackageJson),
        package_lock: "relay-package-lock.json",
        package_lock_bytes: lstatSync(relayPackageLock).size,
        package_lock_sha256: relayInstall.package_lock_sha256,
      },
      console: {
        artifact_manifest: CONSOLE_ARTIFACT_MANIFEST,
        artifact_manifest_sha256: consoleArtifact.manifestSha256,
        package: consoleArtifact.manifest.package,
        files: consoleArtifact.files,
      },
      provenance: {
        release_candidate: {
          path: "RELEASE-CANDIDATE.json",
          sha256: sha256File(releaseManifest),
          size_bytes: lstatSync(releaseManifest).size,
        },
        console_artifact: {
          path: CONSOLE_ARTIFACT_MANIFEST,
          sha256: sha256File(consoleManifest),
          size_bytes: lstatSync(consoleManifest).size,
        },
      },
      build_inputs: buildInputs,
      operator_files: operatorFiles,
      build_context: {
        verifier: {
          path: "verify-build-context.mjs",
          sha256: sha256File(verifier),
          size_bytes: lstatSync(verifier).size,
        },
      },
    };
    writeFileSync(
      join(temporary, "artifact-manifest.json"),
      `${JSON.stringify(manifest, null, 2)}\n`,
      {mode: 0o644},
    );
    assertOutputParentIdentity(reservation);
    renameSync(temporary, output);
    assertOutputParentIdentity(reservation);
    process.stdout.write(
      `${JSON.stringify({
        ok: true,
        output,
        package_sha256: releaseCandidate.actual,
        relay_dependencies: relayInstall.dependency_count,
        console_files: consoleArtifact.files.length,
        source_commit: source.commit,
      })}\n`,
    );
  } catch (error) {
    rmSync(temporary, {recursive: true, force: true});
    throw error;
  } finally {
    closeSync(reservation.descriptor);
  }
}

try {
  main();
} catch (error) {
  process.stderr.write(`self-hosting context failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
}
