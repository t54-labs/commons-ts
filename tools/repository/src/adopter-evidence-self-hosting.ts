import {lstatSync, realpathSync} from "node:fs";
import {isAbsolute, join, relative, resolve, sep} from "node:path";
import {isDeepStrictEqual} from "node:util";
import {array, exactKeys, object, type JsonObject} from "./adopter-evidence-json.ts";
import {
  readJson,
  realDirectory,
  regularFile,
  sameSourceIdentity,
  sha256File,
  sourceIdentity,
  type CandidateEvidence,
} from "./adopter-evidence-identity.ts";
import {assertPublicEvidence} from "./adopter-evidence-privacy.ts";

interface ConsoleFileIdentity {
  path: string;
  sha256: string;
  size_bytes: number;
}

function consoleFileIdentity(
  entry: unknown,
  index: number,
  seen: Set<string>,
): ConsoleFileIdentity {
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
  return {path, sha256: digest, size_bytes: Number(size)};
}

function verifyConsoleFile(consoleRoot: string, identity: ConsoleFileIdentity): void {
  const retained = resolve(consoleRoot, identity.path);
  const relation = relative(consoleRoot, retained);
  if (!relation || relation === ".." || relation.startsWith(`..${sep}`)) {
    throw new Error("self-hosting Console file escapes its artifact root");
  }
  let component = consoleRoot;
  const parts = identity.path.split("/");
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
  if (
    lstatSync(canonicalRetained).size !== identity.size_bytes
    || sha256File(canonicalRetained) !== identity.sha256
  ) throw new Error("self-hosting Console file differs from its manifest");
}

function validateConsoleManifest(
  kit: string,
  manifest: JsonObject,
  current: CandidateEvidence,
): ConsoleFileIdentity[] {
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
    const identity = consoleFileIdentity(entry, index, seen);
    verifyConsoleFile(consoleRoot, identity);
    return identity;
  });
}

export function validateSelfHostingKit(
  directory: string,
  current: CandidateEvidence,
): {
  consoleManifest: JsonObject;
  directory: string;
  manifest: JsonObject;
  manifestSha256: string;
} {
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
  if (typeof identityFilename !== "string") {
    throw new Error("self-hosting kit identity manifest is invalid");
  }
  if (
    packageSection["sha256"] !== current.digest
    || packageSection["bytes"] !== lstatSync(regularFile(
      join(kit, "agent-commons.tgz"),
      "self-hosting package tarball",
    )).size
    || packageSection["original_filename"] !== current.filename
    || packageSection["context_filename"] !== "agent-commons.tgz"
    || identityFilename !== "RELEASE-CANDIDATE.json"
    || !isDeepStrictEqual(packageIdentity, current.manifest)
    || sha256File(join(kit, "agent-commons.tgz")) !== current.digest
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
    || packageSection["identity_manifest_sha256"] !== sha256File(retainedCandidatePath)
    || sha256File(retainedCandidatePath) !== sha256File(current.manifestPath)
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
  const consoleFiles = validateConsoleManifest(kit, consoleManifest, current);
  if (
    !sameSourceIdentity(consoleSource, current.source)
    || consoleSection["artifact_manifest"] !== "CONSOLE-ARTIFACT.json"
    || consoleSection["artifact_manifest_sha256"] !== sha256File(consoleManifestPath)
    || consoleSection["package"] !== consoleManifest["package"]
    || !isDeepStrictEqual(consoleSection["files"], consoleFiles)
  ) throw new Error("self-hosting Console source identity differs from candidate");
  return {
    consoleManifest,
    directory: kit,
    manifest,
    manifestSha256: sha256File(manifestPath),
  };
}
