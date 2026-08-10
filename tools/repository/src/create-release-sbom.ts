import {createHash} from "node:crypto";
import {
  lstatSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join, posix, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {extract as extractTar} from "tar";

type JsonObject = Record<string, unknown>;

const exactStableVersionPattern =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u;

interface CandidateManifest {
  package: string;
  source: {
    commit: string;
    lockfile_sha256: string;
    tree: string;
  };
  tarball: {
    name: string;
    sha256: string;
  };
}

interface LockComponent {
  component: JsonObject;
  dependencies: string[];
  path: string;
  reference: string;
}

function object(value: unknown, label: string): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function string(value: unknown, label: string): string {
  if (typeof value !== "string" || value.length < 1) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}

function regularFile(path: string, label: string): string {
  const absolute = resolve(path);
  const metadata = lstatSync(absolute);
  if (metadata.isSymbolicLink() || !metadata.isFile() || metadata.size < 1) {
    throw new Error(`${label} must be a non-empty regular file`);
  }
  return absolute;
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function parseCandidate(path: string, tarballPath: string): CandidateManifest {
  const candidate = object(JSON.parse(readFileSync(path, "utf8")) as unknown, "candidate");
  const source = object(candidate["source"], "candidate source");
  const tarball = object(candidate["tarball"], "candidate tarball");
  const parsed: CandidateManifest = {
    package: string(candidate["package"], "candidate package"),
    source: {
      commit: string(source["commit"], "candidate commit"),
      lockfile_sha256: string(
        source["lockfile_sha256"],
        "candidate lockfile digest",
      ),
      tree: string(source["tree"], "candidate tree"),
    },
    tarball: {
      name: string(tarball["name"], "candidate tarball name"),
      sha256: string(tarball["sha256"], "candidate tarball digest"),
    },
  };
  if (
    parsed.tarball.name !== basename(tarballPath)
    || parsed.tarball.sha256 !== sha256(tarballPath)
  ) {
    throw new Error("candidate tarball identity does not match exact tarball");
  }
  return parsed;
}

async function exactPackageJson(tarballPath: string): Promise<JsonObject> {
  const temporary = mkdtempSync(join(tmpdir(), "commons-release-sbom-"));
  try {
    await extractTar({
      cwd: temporary,
      file: tarballPath,
      filter: (path) => path === "package/package.json",
      preservePaths: false,
      strict: true,
    });
    return object(
      JSON.parse(readFileSync(join(temporary, "package", "package.json"), "utf8")) as unknown,
      "exact package.json",
    );
  } finally {
    rmSync(temporary, {force: true, recursive: true});
  }
}

function uuidFromDigest(digest: string): string {
  const characters = digest.slice(0, 32).split("");
  characters[12] = "5";
  characters[16] = ((Number.parseInt(characters[16] ?? "0", 16) & 0x3) | 0x8)
    .toString(16);
  const hex = characters.join("");
  return `urn:uuid:${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function packageNameFromLockPath(path: string): string {
  const marker = "node_modules/";
  const index = path.lastIndexOf(marker);
  if (index < 0) throw new Error(`unsupported production lock path: ${path}`);
  const name = path.slice(index + marker.length);
  if (!name || name.includes("/node_modules/")) {
    throw new Error(`invalid production lock package name: ${path}`);
  }
  return name;
}

function purlName(name: string): string {
  if (name.startsWith("@")) {
    const [scope, packageName, ...rest] = name.split("/");
    if (!scope || !packageName || rest.length > 0) {
      throw new Error(`invalid scoped npm package name: ${name}`);
    }
    return `${encodeURIComponent(scope)}/${encodeURIComponent(packageName)}`;
  }
  if (name.includes("/")) throw new Error(`invalid npm package name: ${name}`);
  return encodeURIComponent(name);
}

function packagePurl(name: string, version: string): string {
  return `pkg:npm/${purlName(name)}@${version}`;
}

function purl(name: string, version: string, path: string): string {
  return `${packagePurl(name, version)}?lock_path=${encodeURIComponent(path)}`;
}

function integrityHashes(integrity: unknown): JsonObject[] {
  if (typeof integrity !== "string") return [];
  const match = /^(sha256|sha384|sha512)-([A-Za-z0-9+/=]+)$/u.exec(integrity);
  if (!match?.[1] || !match[2]) throw new Error("package-lock integrity is invalid");
  const algorithm = match[1].toUpperCase().replace("SHA", "SHA-");
  return [{alg: algorithm, content: Buffer.from(match[2], "base64").toString("hex")}];
}

function licenses(value: unknown): JsonObject[] {
  if (typeof value !== "string" || value.length < 1) return [];
  return /^[A-Za-z0-9.+-]+$/u.test(value)
    ? [{license: {id: value}}]
    : [{license: {name: value}}];
}

function dependencyNames(entry: JsonObject): Array<{name: string; optional: boolean}> {
  const values = new Map<string, boolean>();
  const peerMetadata = entry["peerDependenciesMeta"] === undefined
    ? {}
    : object(entry["peerDependenciesMeta"], "lock peerDependenciesMeta");
  for (const field of [
    "dependencies",
    "peerDependencies",
    "optionalDependencies",
  ] as const) {
    const raw = entry[field];
    if (raw === undefined) continue;
    for (const name of Object.keys(object(raw, `lock ${field}`))) {
      const optional = field === "optionalDependencies"
        || (field === "peerDependencies"
          && peerMetadata[name] !== undefined
          && object(peerMetadata[name], `peer metadata ${name}`)["optional"] === true);
      values.set(name, (values.get(name) ?? true) && optional);
    }
  }
  return [...values].map(([name, optional]) => ({name, optional}));
}

function dependencyField(entry: JsonObject, field: string): JsonObject {
  return entry[field] === undefined ? {} : object(entry[field], field);
}

function canonicalJson(value: unknown): string {
  const canonical = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(canonical);
    if (typeof input !== "object" || input === null) return input;
    return Object.fromEntries(
      Object.entries(input as JsonObject)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, nested]) => [key, canonical(nested)]),
    );
  };
  return JSON.stringify(canonical(value));
}

function resolveDependencyPath(
  packages: JsonObject,
  parentPath: string,
  name: string,
): string | null {
  let directory = parentPath;
  for (;;) {
    const candidate = directory
      ? posix.join(directory, "node_modules", name)
      : posix.join("node_modules", name);
    if (packages[candidate] !== undefined) return candidate;
    if (!directory || directory === ".") break;
    const parent = posix.dirname(directory);
    if (parent === directory) break;
    directory = parent === "." ? "" : parent;
  }
  return null;
}

function lockComponent(path: string, raw: unknown): LockComponent {
  const entry = object(raw, `lock entry ${path}`);
  const name = packageNameFromLockPath(path);
  const version = string(entry["version"], `lock version ${path}`);
  const reference = purl(name, version, path);
  const resolved = entry["resolved"];
  const component: JsonObject = {
    "bom-ref": reference,
    type: "library",
    name,
    version,
    purl: packagePurl(name, version),
    ...(integrityHashes(entry["integrity"]).length > 0
      ? {hashes: integrityHashes(entry["integrity"])}
      : {}),
    ...(licenses(entry["license"]).length > 0
      ? {licenses: licenses(entry["license"])}
      : {}),
    ...(typeof resolved === "string"
      ? {externalReferences: [{type: "distribution", url: resolved}]}
      : {}),
    properties: [{name: "commons:npm-lock-path", value: path}],
  };
  return {component, dependencies: [], path, reference};
}

export function createReleaseSbom(
  lockfileRaw: unknown,
  packageJson: JsonObject,
  candidate: CandidateManifest,
): JsonObject {
  const lockfile = object(lockfileRaw, "package-lock.json");
  if (lockfile["lockfileVersion"] !== 3) {
    throw new Error("release SBOM requires package-lock version 3");
  }
  const packages = object(lockfile["packages"], "package-lock packages");
  const workspace = object(
    packages["packages/agent-commons"],
    "agent-commons workspace lock entry",
  );
  const packageName = string(packageJson["name"], "package name");
  const packageVersion = string(packageJson["version"], "package version");
  if (
    packageName !== "agent-commons"
    || candidate.package !== `${packageName}@${packageVersion}`
    || workspace["version"] !== packageVersion
  ) {
    throw new Error("exact package identity differs from release lock and candidate");
  }
  for (const field of [
    "dependencies",
    "optionalDependencies",
    "peerDependencies",
    "peerDependenciesMeta",
  ]) {
    if (
      canonicalJson(dependencyField(packageJson, field))
      !== canonicalJson(dependencyField(workspace, field))
    ) {
      throw new Error(`exact package ${field} differ from package-lock workspace entry`);
    }
  }
  const directRequests = dependencyNames(packageJson);
  const directSpecifications = new Map<string, string>();
  for (const field of ["peerDependencies", "dependencies", "optionalDependencies"]) {
    for (const [name, specification] of Object.entries(dependencyField(packageJson, field))) {
      directSpecifications.set(name, string(specification, `${field} ${name}`));
    }
  }
  const components = new Map<string, LockComponent>();
  const pending = directRequests.map(({name, optional}) => ({
    name,
    optional,
    parentPath: "packages/agent-commons",
  }));
  const agentDependencies: string[] = [];
  while (pending.length > 0) {
    const request = pending.pop();
    if (!request) continue;
    const path = resolveDependencyPath(packages, request.parentPath, request.name);
    if (!path) {
      if (request.optional) continue;
      throw new Error(
        `package-lock cannot resolve ${request.name} from ${request.parentPath}`,
      );
    }
    let component = components.get(path);
    if (!component) {
      component = lockComponent(path, packages[path]);
      components.set(path, component);
      for (const dependency of dependencyNames(object(packages[path], `lock entry ${path}`))) {
        pending.push({...dependency, parentPath: path});
      }
    }
    const parent = request.parentPath === "packages/agent-commons"
      ? null
      : components.get(request.parentPath);
    if (parent) parent.dependencies.push(component.reference);
    else agentDependencies.push(component.reference);
  }
  for (const {name, optional} of directRequests) {
    const path = resolveDependencyPath(packages, "packages/agent-commons", name);
    if ((!path || !components.has(path)) && optional) continue;
    if (!path || !components.has(path)) {
      throw new Error(`exact direct dependency is absent from lock closure: ${name}`);
    }
    const expectedVersion = directSpecifications.get(name);
    if (
      expectedVersion
      && exactStableVersionPattern.test(expectedVersion)
      && object(packages[path], `lock entry ${path}`)["version"] !== expectedVersion
    ) {
      throw new Error(`exact direct dependency version differs from lock: ${name}`);
    }
  }
  const digest = candidate.tarball.sha256;
  const agentReference = `pkg:npm/agent-commons@${packageVersion}`;
  const sorted = [...components.values()].sort((left, right) =>
    left.reference.localeCompare(right.reference),
  );
  return {
    $schema: "https://cyclonedx.org/schema/bom-1.5.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.5",
    serialNumber: uuidFromDigest(digest),
    version: 1,
    metadata: {
      component: {
        "bom-ref": agentReference,
        type: "application",
        name: packageName,
        version: packageVersion,
        purl: agentReference,
        hashes: [{alg: "SHA-256", content: digest}],
        licenses: licenses(packageJson["license"]),
        properties: [
          {name: "commons:candidate:sha256", value: digest},
          {name: "commons:source:commit", value: candidate.source.commit},
          {name: "commons:source:tree", value: candidate.source.tree},
          {name: "commons:source:lockfile-sha256", value: candidate.source.lockfile_sha256},
        ],
      },
    },
    components: sorted.map((entry) => entry.component),
    dependencies: [
      {ref: agentReference, dependsOn: [...new Set(agentDependencies)].sort()},
      ...sorted.map((entry) => ({
        ref: entry.reference,
        dependsOn: [...new Set(entry.dependencies)].sort(),
      })),
    ],
  };
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      candidate: {type: "string"},
      lockfile: {type: "string"},
      output: {type: "string"},
      tarball: {type: "string"},
    },
    strict: true,
  });
  const lockfile = regularFile(
    string(values.lockfile, "--lockfile"),
    "package-lock.json",
  );
  const candidatePath = regularFile(
    string(values.candidate, "--candidate"),
    "candidate manifest",
  );
  const tarball = regularFile(
    string(values.tarball, "--tarball"),
    "exact tarball",
  );
  const output = resolve(string(values.output, "--output"));
  const packageJson = await exactPackageJson(tarball);
  const candidate = parseCandidate(candidatePath, tarball);
  if (candidate.source.lockfile_sha256 !== sha256(lockfile)) {
    throw new Error("candidate lockfile digest does not match the selected package-lock.json");
  }
  const sbom = createReleaseSbom(
    JSON.parse(readFileSync(lockfile, "utf8")) as unknown,
    packageJson,
    candidate,
  );
  writeFileSync(output, `${JSON.stringify(sbom, null, 2)}\n`, {
    encoding: "utf8",
    flag: "wx",
    mode: 0o644,
  });
  process.stdout.write(
    `${JSON.stringify({ok: true, output, package: candidate.package, sha256: candidate.tarball.sha256})}\n`,
  );
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
