import {isDeepStrictEqual} from "node:util";
import type {CandidateEvidence} from "./adopter-evidence-identity.ts";
import {array, exactKeys, object, type JsonObject} from "./adopter-evidence-json.ts";
import {createReleaseSbom} from "./create-release-sbom.ts";

export function validateCandidateSbom(
  sbom: JsonObject,
  current: CandidateEvidence,
  lockfile: unknown,
  packageJson: JsonObject,
): JsonObject {
  exactKeys(sbom, [
    "$schema",
    "bomFormat",
    "components",
    "dependencies",
    "metadata",
    "serialNumber",
    "specVersion",
    "version",
  ], "candidate SBOM");
  if (
    sbom["$schema"] !== "https://cyclonedx.org/schema/bom-1.5.schema.json"
    || sbom["bomFormat"] !== "CycloneDX"
    || sbom["specVersion"] !== "1.5"
    || sbom["version"] !== 1
    || !/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u
      .test(String(sbom["serialNumber"] ?? ""))
  ) throw new Error("candidate SBOM has an unsupported CycloneDX schema");

  const metadata = object(sbom["metadata"], "candidate SBOM metadata");
  exactKeys(metadata, ["component"], "candidate SBOM metadata");
  const component = object(metadata["component"], "candidate SBOM component");
  exactKeys(component, [
    "bom-ref",
    "hashes",
    "licenses",
    "name",
    "properties",
    "purl",
    "type",
    "version",
  ], "candidate SBOM component");
  const reference = `pkg:npm/agent-commons@${current.version}`;
  if (
    component["bom-ref"] !== reference
    || component["purl"] !== reference
    || component["type"] !== "application"
    || component["name"] !== "agent-commons"
    || component["version"] !== current.version
  ) throw new Error("candidate SBOM component differs from the retained package");

  const hashes = array(component["hashes"], "candidate SBOM component hashes");
  if (!isDeepStrictEqual(hashes, [{alg: "SHA-256", content: current.digest}])) {
    throw new Error("candidate SBOM digest differs from the retained tarball");
  }
  const properties = array(component["properties"], "candidate SBOM component properties");
  const expectedProperties = [
    {name: "commons:candidate:sha256", value: current.digest},
    {name: "commons:source:commit", value: current.source.commit},
    {name: "commons:source:tree", value: current.source.tree},
    {name: "commons:source:lockfile-sha256", value: current.source.lockfile_sha256},
  ];
  if (!isDeepStrictEqual(properties, expectedProperties)) {
    throw new Error("candidate SBOM source or tarball properties differ from the candidate");
  }
  array(component["licenses"], "candidate SBOM licenses");
  array(sbom["components"], "candidate SBOM components");
  const dependencies = array(sbom["dependencies"], "candidate SBOM dependencies");
  const rootDependency = dependencies[0];
  if (
    !rootDependency
    || object(rootDependency, "candidate SBOM root dependency")["ref"] !== reference
  ) throw new Error("candidate SBOM dependency graph omits the retained package");
  const expected = createReleaseSbom(lockfile, packageJson, {
    package: current.package,
    source: current.source,
    tarball: {name: current.filename, sha256: current.digest},
  });
  if (sbom["serialNumber"] !== expected["serialNumber"]) {
    throw new Error("candidate SBOM serial number differs from the retained tarball");
  }
  if (!isDeepStrictEqual(sbom, expected)) {
    throw new Error("candidate SBOM differs from the exact production dependency closure");
  }
  return sbom;
}
