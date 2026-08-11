import {array, exactKeys, object, type JsonObject} from "./adopter-evidence-json.ts";
import {
  sameSourceIdentity,
  sourceIdentity,
  type CandidateEvidence,
} from "./adopter-evidence-identity.ts";
import type {CompatibilityReportProjection} from "./compatibility-report.ts";

export interface M7RunEvidenceProjection {
  schema_version: 1;
  ok: true;
  package: string;
  tarball_sha256: string;
  source: CandidateEvidence["source"];
  candidate_runtime: {
    installed: true;
    package: string;
    tarball_sha256: string;
  };
  package_lifecycle: {
    retained_release_candidate: true;
    tarball_sha256: string;
  };
  toolchain: {
    platform: "darwin";
    architecture: "arm64";
    node: "v24.14.0";
    npm: "11.19.0";
  };
  oracle: {
    package: string;
    source_commit: string;
    artifact: string;
    sha256: string;
  };
  gates: Array<{id: string; command: string; passed: true}>;
}

const m7Gates = [
  {id: "typescript-source", command: "npm run check"},
  {
    id: "frozen-python-cli-manifest",
    command: "npm run test:compat:cli-manifest --workspace agent-commons",
  },
  {
    id: "frozen-python-compatibility-matrix",
    command: "npm run test:compat:python --workspace agent-commons",
  },
  {
    id: "exact-npm-package-lifecycle",
    command: "npm run test:package:install --workspace agent-commons",
  },
] as const;

export function validateM7RunEvidence(
  report: JsonObject,
  current: Pick<CandidateEvidence, "digest" | "package" | "source">,
  compatibility: CompatibilityReportProjection,
): M7RunEvidenceProjection {
  exactKeys(
    report,
    [
      "gates",
      "ok",
      "oracle",
      "package",
      "package_lifecycle",
      "schema_version",
      "source",
      "tarball_sha256",
      "toolchain",
      "candidate_runtime",
    ],
    "M7 run report",
  );
  if (
    report["schema_version"] !== 1
    || report["ok"] !== true
    || report["package"] !== current.package
  ) throw new Error("M7 run report differs from the exact candidate package");
  if (report["tarball_sha256"] !== current.digest) {
    throw new Error("M7 run tarball differs from the exact candidate");
  }
  const candidateRuntime = object(report["candidate_runtime"], "M7 candidate runtime");
  exactKeys(
    candidateRuntime,
    ["installed", "package", "tarball_sha256"],
    "M7 candidate runtime",
  );
  if (
    candidateRuntime["installed"] !== true
    || candidateRuntime["package"] !== current.package
    || candidateRuntime["tarball_sha256"] !== current.digest
  ) throw new Error("M7 matrix did not use the retained candidate runtime");
  const packageLifecycle = object(report["package_lifecycle"], "M7 package lifecycle");
  exactKeys(
    packageLifecycle,
    ["retained_release_candidate", "tarball_sha256"],
    "M7 package lifecycle",
  );
  if (
    packageLifecycle["retained_release_candidate"] !== true
    || packageLifecycle["tarball_sha256"] !== current.digest
  ) throw new Error("M7 package lifecycle did not use the retained candidate");
  const source = sourceIdentity(report["source"], "M7 run source identity");
  if (!sameSourceIdentity(source, current.source)) {
    throw new Error("M7 run source identity differs from the exact candidate");
  }
  const toolchain = object(report["toolchain"], "M7 run toolchain");
  exactKeys(toolchain, ["architecture", "node", "npm", "platform"], "M7 run toolchain");
  if (
    toolchain["platform"] !== "darwin"
    || toolchain["architecture"] !== "arm64"
    || toolchain["node"] !== "v24.14.0"
    || toolchain["npm"] !== "11.19.0"
  ) {
    throw new Error("M7 run report used an unsupported toolchain");
  }
  const oracle = object(report["oracle"], "M7 run oracle");
  exactKeys(oracle, ["artifact", "package", "sha256", "source_commit"], "M7 run oracle");
  if (
    oracle["package"] !== `${compatibility.oracle.package}@${compatibility.oracle.version}`
    || oracle["source_commit"] !== compatibility.oracle.sourceCommit
    || oracle["artifact"] !== compatibility.oracle.artifact
    || oracle["sha256"] !== compatibility.oracle.sha256
  ) throw new Error("M7 run oracle differs from the validated compatibility oracle");
  const gates = array(report["gates"], "M7 run gates");
  if (gates.length !== m7Gates.length) throw new Error("M7 run report omitted a required gate");
  const projectedGates = gates.map((entry, index) => {
    const gate = object(entry, `M7 run gate ${String(index + 1)}`);
    exactKeys(gate, ["command", "id", "passed"], `M7 run gate ${String(index + 1)}`);
    const expected = m7Gates[index];
    if (!expected || gate["id"] !== expected.id || gate["command"] !== expected.command || gate["passed"] !== true) {
      throw new Error(`M7 run gate ${String(index + 1)} is invalid or did not pass`);
    }
    return {id: expected.id, command: expected.command, passed: true as const};
  });
  return {
    schema_version: 1,
    ok: true,
    package: current.package,
    tarball_sha256: current.digest,
    source,
    candidate_runtime: {
      installed: true,
      package: current.package,
      tarball_sha256: current.digest,
    },
    package_lifecycle: {
      retained_release_candidate: true,
      tarball_sha256: current.digest,
    },
    toolchain: {
      platform: "darwin",
      architecture: "arm64",
      node: "v24.14.0",
      npm: "11.19.0",
    },
    oracle: {
      package: `${compatibility.oracle.package}@${compatibility.oracle.version}`,
      source_commit: compatibility.oracle.sourceCommit,
      artifact: compatibility.oracle.artifact,
      sha256: compatibility.oracle.sha256,
    },
    gates: projectedGates,
  };
}
