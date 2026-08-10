import {createHash} from "node:crypto";
import {lstatSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {verify, type Bundle} from "sigstore";

type JsonObject = Record<string, unknown>;

export interface NpmProvenanceExpectation {
  commit: string;
  packageName: string;
  repository: string;
  sha512: string;
  tag: string;
  version: string;
  workflowPath: string;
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

function exactRegex(value: string): string {
  return `^${value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&")}$`;
}

function approvedRegistryUrl(value: string, label: string): URL {
  const url = new URL(value);
  if (
    url.origin !== "https://registry.npmjs.org"
    || url.username
    || url.password
  ) {
    throw new Error(`${label} must use the official npm registry origin`);
  }
  return url;
}

async function fetchJson(url: URL, label: string): Promise<unknown> {
  const response = await fetch(url, {
    headers: {accept: "application/json"},
    redirect: "error",
    signal: AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`${label} request failed with HTTP ${String(response.status)}`);
  return response.json() as Promise<unknown>;
}

export function validateNpmProvenanceStatement(
  raw: unknown,
  expected: NpmProvenanceExpectation,
): void {
  const statement = object(raw, "npm provenance statement");
  if (
    statement["_type"] !== "https://in-toto.io/Statement/v1"
    || statement["predicateType"] !== "https://slsa.dev/provenance/v1"
  ) {
    throw new Error("npm provenance statement has an unsupported type");
  }
  const subjects = statement["subject"];
  if (!Array.isArray(subjects) || subjects.length !== 1) {
    throw new Error("npm provenance must contain exactly one subject");
  }
  const subject = object(subjects[0], "npm provenance subject");
  const digest = object(subject["digest"], "npm provenance subject digest");
  if (
    subject["name"] !== `pkg:npm/${expected.packageName}@${expected.version}`
    || digest["sha512"] !== expected.sha512
  ) {
    throw new Error("npm provenance subject does not match the registry tarball");
  }
  const predicate = object(statement["predicate"], "npm provenance predicate");
  const buildDefinition = object(
    predicate["buildDefinition"],
    "npm provenance build definition",
  );
  if (
    buildDefinition["buildType"]
      !== "https://slsa-framework.github.io/github-actions-buildtypes/workflow/v1"
  ) {
    throw new Error("npm provenance was not produced by the GitHub Actions builder");
  }
  const external = object(
    buildDefinition["externalParameters"],
    "npm provenance external parameters",
  );
  const workflow = object(external["workflow"], "npm provenance workflow");
  if (
    workflow["repository"] !== expected.repository
    || workflow["ref"] !== `refs/tags/${expected.tag}`
    || workflow["path"] !== `/${expected.workflowPath}`
  ) {
    throw new Error("npm provenance workflow identity does not match the release workflow");
  }
  const resolved = buildDefinition["resolvedDependencies"];
  if (!Array.isArray(resolved)) {
    throw new Error("npm provenance resolved dependencies are missing");
  }
  const expectedUri = `git+${expected.repository}@refs/tags/${expected.tag}`;
  const source = resolved.find((value) => {
    const dependency = object(value, "npm provenance resolved dependency");
    return dependency["uri"] === expectedUri;
  });
  if (!source) throw new Error("npm provenance is missing the tagged source dependency");
  if (object(object(source, "tagged source")["digest"], "tagged source digest")["gitCommit"] !== expected.commit) {
    throw new Error("npm provenance source commit differs from the release commit");
  }
  const runDetails = object(predicate["runDetails"], "npm provenance run details");
  const builder = object(runDetails["builder"], "npm provenance builder");
  if (builder["id"] !== "https://github.com/actions/runner/github-hosted") {
    throw new Error("npm provenance was not produced on a GitHub-hosted runner");
  }
}

async function verifyNpmProvenance(options: {
  commit: string;
  packageName: string;
  registry: string;
  repository: string;
  tag: string;
  tarball: string;
  version: string;
  workflowPath: string;
}): Promise<{attestations_url: string; package: string; sha512: string}> {
  if (!/^[a-f0-9]{40,64}$/u.test(options.commit)) throw new Error("commit is invalid");
  if (
    !/^v(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/u.test(options.tag)
    || options.tag !== `v${options.version}`
  ) {
    throw new Error("tag and version do not match stable release syntax");
  }
  if (options.packageName !== "agent-commons") throw new Error("package name is invalid");
  const tarballPath = resolve(options.tarball);
  const tarballMetadata = lstatSync(tarballPath);
  if (tarballMetadata.isSymbolicLink() || !tarballMetadata.isFile() || tarballMetadata.size < 1) {
    throw new Error("exact npm tarball must be a non-empty regular file");
  }
  const tarballBytes = readFileSync(tarballPath);
  const sha512Base64 = createHash("sha512").update(tarballBytes).digest("base64");
  const sha512Hex = createHash("sha512").update(tarballBytes).digest("hex");
  const registry = approvedRegistryUrl(options.registry, "npm registry");
  if (registry.pathname !== "/") throw new Error("npm registry URL must end at the origin root");
  const versionUrl = new URL(
    `/${encodeURIComponent(options.packageName)}/${encodeURIComponent(options.version)}`,
    registry,
  );
  const versionDocument = object(await fetchJson(versionUrl, "npm version"), "npm version");
  const dist = object(versionDocument["dist"], "npm distribution");
  if (dist["integrity"] !== `sha512-${sha512Base64}`) {
    throw new Error("npm distribution integrity differs from the exact tarball");
  }
  approvedRegistryUrl(string(dist["tarball"], "npm tarball URL"), "npm tarball URL");
  const attestationDescriptor = object(dist["attestations"], "npm attestations");
  const attestationUrl = approvedRegistryUrl(
    string(attestationDescriptor["url"], "npm attestations URL"),
    "npm attestations URL",
  );
  const attestationDocument = object(
    await fetchJson(attestationUrl, "npm attestations"),
    "npm attestations",
  );
  const attestations = attestationDocument["attestations"];
  if (!Array.isArray(attestations)) throw new Error("npm attestations list is missing");
  const provenanceEntries = attestations.filter(
    (value) => object(value, "npm attestation")["predicateType"]
      === "https://slsa.dev/provenance/v1",
  );
  if (provenanceEntries.length !== 1) {
    throw new Error("npm registry must expose exactly one provenance attestation");
  }
  const provenance = object(provenanceEntries[0], "npm provenance attestation");
  const bundle = object(provenance["bundle"], "npm provenance bundle") as Bundle;
  const certificateIdentity = `${options.repository}/${options.workflowPath}@refs/tags/${options.tag}`;
  await verify(bundle, {
    certificateIdentityURI: exactRegex(certificateIdentity),
    certificateIssuer: "https://token.actions.githubusercontent.com",
    ctLogThreshold: 1,
    tlogThreshold: 1,
  });
  const envelope = object(bundle["dsseEnvelope"], "npm provenance DSSE envelope");
  const payload = string(envelope["payload"], "npm provenance DSSE payload");
  const statement = JSON.parse(Buffer.from(payload, "base64").toString("utf8")) as unknown;
  validateNpmProvenanceStatement(statement, {
    commit: options.commit,
    packageName: options.packageName,
    repository: options.repository,
    sha512: sha512Hex,
    tag: options.tag,
    version: options.version,
    workflowPath: options.workflowPath,
  });
  return {
    attestations_url: attestationUrl.href,
    package: `${options.packageName}@${options.version}`,
    sha512: sha512Hex,
  };
}

async function main(): Promise<void> {
  const {values} = parseArgs({
    options: {
      commit: {type: "string"},
      package: {type: "string", default: "agent-commons"},
      registry: {type: "string", default: "https://registry.npmjs.org/"},
      repository: {type: "string", default: "https://github.com/t54-labs/commons-ts"},
      tag: {type: "string"},
      tarball: {type: "string"},
      version: {type: "string"},
      workflow: {type: "string", default: ".github/workflows/release.yml"},
    },
    strict: true,
  });
  const result = await verifyNpmProvenance({
    commit: string(values.commit, "--commit"),
    packageName: string(values.package, "--package"),
    registry: string(values.registry, "--registry"),
    repository: string(values.repository, "--repository"),
    tag: string(values.tag, "--tag"),
    tarball: string(values.tarball, "--tarball"),
    version: string(values.version, "--version"),
    workflowPath: string(values.workflow, "--workflow"),
  });
  process.stdout.write(`${JSON.stringify({ok: true, ...result})}\n`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
