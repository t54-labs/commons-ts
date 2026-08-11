import {existsSync, readFileSync} from "node:fs";
import {isDeepStrictEqual} from "node:util";
import {repositoryPath, sha256} from "./repository.ts";

type JsonObject = Record<string, unknown>;

export interface CompatibilityGateProjection {
  id: string;
  command: string;
  coverage: string;
}

export interface AcceptedDifferenceProjection {
  id: string;
  classification: string;
  adr: string;
  migrationNote: string;
  versionDecision: string;
}

export interface CompatibilityReportProjection {
  schemaVersion: 1;
  decision: "compatible_with_documented_extensions_and_safety_corrections";
  implementation: {
    package: string;
    version: string;
    runtime: string;
    pythonRuntimeRequired: false;
  };
  oracle: {
    package: string;
    version: string;
    sourceCommit: string;
    artifact: string;
    sha256: string;
    role: "black_box_test_oracle_only";
  };
  preservedContracts: string[];
  gates: CompatibilityGateProjection[];
  acceptedDifferences: AcceptedDifferenceProjection[];
  knownLimitations: string[];
  scope: {
    independentTypeScriptProduct: true;
    t54ProductionCutover: false;
    pythonRetirement: false;
  };
}

export interface CompatibilityReportValidation {
  failures: string[];
  projection?: CompatibilityReportProjection;
}

const packageVersionPattern =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;

const requiredCompatibilityGates = [
  {
    id: "frozen-cli-process-matrix",
    command: "npm run test:gate:m7",
    coverage: "95 command leaves and four Python/TypeScript client/Relay pairings",
  },
  {
    id: "python-test-parity",
    command: "npm run check:parity",
    coverage: "every frozen Python core and release test mapped to executable TypeScript evidence",
  },
  {
    id: "sqlite-and-protocol-hardening",
    command: "npm run test:gate:m10:migrations && npm run test:gate:m10:durability && npm run test:gate:m10:leases",
    coverage: "migration faults, generation backups, inbox/SSE durability, and fenced lease linearizability",
  },
  {
    id: "exact-artifact-runtime",
    command: "npm run test:gate:m8",
    coverage: "exact npm tarball, Codex, Claude Code, Cline, daemon/Relay restart, and cursor recovery",
  },
] as const;

function object(value: unknown, label: string): JsonObject {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${label} must be an object`);
  }
  return value as JsonObject;
}

function array(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} must be an array`);
  return value;
}

function json(root: string, path: string): JsonObject {
  return object(
    JSON.parse(readFileSync(repositoryPath(root, path), "utf8")) as unknown,
    path,
  );
}

function exactKeys(
  value: JsonObject,
  expected: readonly string[],
  label: string,
  failures: string[],
): void {
  if (!isDeepStrictEqual(Object.keys(value).sort(), [...expected].sort())) {
    failures.push(`${label} has unexpected or missing fields`);
  }
}

function compatibilityReportPath(packageJson: JsonObject): string {
  const version = packageJson["version"];
  if (typeof version !== "string" || !packageVersionPattern.test(version)) {
    throw new Error("agent-commons package version must be valid semantic version");
  }
  return `compatibility/reports/typescript-${version}.json`;
}

function stringArray(
  value: unknown,
  label: string,
  failures: string[],
): string[] {
  const values = array(value, label);
  if (
    values.length < 1
    || values.some((entry) => typeof entry !== "string" || entry.length === 0)
  ) {
    failures.push(`${label} must contain non-empty strings`);
    return [];
  }
  return values as string[];
}

function checkCompatibilityGates(
  value: unknown,
  failures: string[],
): CompatibilityGateProjection[] {
  const gates = array(value, "compatibility gates");
  const expectedById = new Map<string, (typeof requiredCompatibilityGates)[number]>(
    requiredCompatibilityGates.map((gate) => [gate.id, gate]),
  );
  const observedIds = new Set<string>();

  if (gates.length !== requiredCompatibilityGates.length) {
    failures.push(
      `compatibility report must contain exactly ${String(requiredCompatibilityGates.length)} executable gates`,
    );
  }

  for (const [index, raw] of gates.entries()) {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      failures.push(`compatibility gate ${String(index + 1)} must be an object`);
      continue;
    }
    const gate = raw as JsonObject;
    exactKeys(gate, ["command", "coverage", "id"], `compatibility gate ${String(index + 1)}`, failures);
    const id = gate["id"];
    if (typeof id !== "string" || id.length === 0) {
      failures.push(`compatibility gate ${String(index + 1)} has an invalid ID`);
      continue;
    }
    if (observedIds.has(id)) failures.push(`compatibility gate ID is duplicated: ${id}`);
    observedIds.add(id);

    const expected = expectedById.get(id);
    if (!expected) {
      failures.push(`compatibility report contains an unexpected gate: ${id}`);
      continue;
    }
    if (gate["command"] !== expected.command) {
      failures.push(`${id} command differs from the required executable gate`);
    }
    if (gate["coverage"] !== expected.coverage) {
      failures.push(`${id} coverage differs from the required compatibility evidence`);
    }
  }

  for (const expected of requiredCompatibilityGates) {
    if (!observedIds.has(expected.id)) {
      failures.push(`compatibility report omits required executable gate: ${expected.id}`);
    }
  }
  return requiredCompatibilityGates.map((gate) => ({...gate}));
}

function differenceLabel(id: unknown): string {
  return typeof id === "string" && id ? id : "difference";
}

function recordDifferenceId(
  difference: JsonObject,
  observedIds: Set<string>,
  failures: string[],
): unknown {
  const id = difference["id"];
  if (typeof id !== "string" || !id || observedIds.has(id)) {
    failures.push("accepted difference IDs must be unique");
  } else {
    observedIds.add(id);
  }
  return id;
}

function differenceDecision(
  difference: JsonObject,
  id: unknown,
  failures: string[],
): {classification: unknown; versionDecision: unknown} {
  const classification = difference["classification"];
  const versionDecision = difference["versionDecision"];
  if (
    typeof classification !== "string"
    || !classification
    || typeof versionDecision !== "string"
    || !versionDecision
  ) {
    failures.push(`${differenceLabel(id)} lacks classification or version decision`);
  }
  return {classification, versionDecision};
}

function differenceDocumentation(
  root: string,
  difference: JsonObject,
  id: unknown,
  failures: string[],
): Partial<Record<"adr" | "migrationNote", string>> {
  const paths: Partial<Record<"adr" | "migrationNote", string>> = {};
  for (const field of ["adr", "migrationNote"] as const) {
    const path = difference[field];
    if (typeof path !== "string" || !path || !existsSync(repositoryPath(root, path))) {
      failures.push(`${differenceLabel(id)} has a missing ${field}`);
    } else {
      paths[field] = path;
    }
  }
  return paths;
}

function projectAcceptedDifference(
  id: unknown,
  decision: ReturnType<typeof differenceDecision>,
  paths: ReturnType<typeof differenceDocumentation>,
): AcceptedDifferenceProjection | null {
  if (
    typeof id !== "string"
    || !id
    || typeof decision.classification !== "string"
    || !decision.classification
    || typeof decision.versionDecision !== "string"
    || !decision.versionDecision
    || !paths.adr
    || !paths.migrationNote
  ) return null;
  return {
    id,
    classification: decision.classification,
    adr: paths.adr,
    migrationNote: paths.migrationNote,
    versionDecision: decision.versionDecision,
  };
}

function checkAcceptedDifferences(
  root: string,
  value: unknown,
  failures: string[],
): AcceptedDifferenceProjection[] {
  const differences = array(value, "accepted differences");
  const differenceIds = new Set<string>();
  const projection: AcceptedDifferenceProjection[] = [];
  for (const raw of differences) {
    const difference = object(raw, "accepted difference");
    exactKeys(
      difference,
      ["adr", "classification", "id", "migrationNote", "versionDecision"],
      "accepted difference",
      failures,
    );
    const id = recordDifferenceId(difference, differenceIds, failures);
    const decision = differenceDecision(difference, id, failures);
    const paths = differenceDocumentation(root, difference, id, failures);
    const projected = projectAcceptedDifference(id, decision, paths);
    if (projected) projection.push(projected);
  }
  if (differences.length < 1) failures.push("accepted difference ledger is empty");
  return projection;
}

function implementationIdentityDiffers(
  report: JsonObject,
  implementation: JsonObject,
  packageName: unknown,
  packageVersion: unknown,
  nodeEngine: unknown,
): boolean {
  return report["schemaVersion"] !== 1
    || report["decision"] !== "compatible_with_documented_extensions_and_safety_corrections"
    || typeof packageName !== "string"
    || typeof packageVersion !== "string"
    || typeof nodeEngine !== "string"
    || implementation["package"] !== packageName
    || implementation["version"] !== packageVersion
    || implementation["runtime"] !== `node ${String(nodeEngine)}`
    || implementation["pythonRuntimeRequired"] !== false;
}

function validateImplementationIdentity(
  report: JsonObject,
  baseline: JsonObject,
  implementation: JsonObject,
  packageName: unknown,
  packageVersion: unknown,
  nodeEngine: unknown,
  failures: string[],
): void {
  if (baseline["schemaVersion"] !== 1) failures.push("source baseline schema is invalid");
  if (implementationIdentityDiffers(
    report,
    implementation,
    packageName,
    packageVersion,
    nodeEngine,
  )) {
    failures.push("implementation identity differs from the current package");
  }
}

function reportOracleIdentityIsValid(oracle: JsonObject): boolean {
  return typeof oracle["package"] === "string"
    && typeof oracle["version"] === "string"
    && typeof oracle["sourceCommit"] === "string"
    && /^[a-f0-9]{40,64}$/u.test(oracle["sourceCommit"])
    && typeof oracle["artifact"] === "string"
    && typeof oracle["sha256"] === "string"
    && /^[a-f0-9]{64}$/u.test(oracle["sha256"]);
}

function sourceOracleIdentityIsValid(
  sourceOracle: JsonObject,
  sourceDistribution: JsonObject,
): boolean {
  return typeof sourceDistribution["name"] === "string"
    && typeof sourceDistribution["version"] === "string"
    && typeof sourceOracle["sourceCommit"] === "string"
    && typeof sourceOracle["artifact"] === "string"
    && typeof sourceOracle["sha256"] === "string";
}

function oracleMatchesSourceBaseline(
  oracle: JsonObject,
  sourceOracle: JsonObject,
  sourceDistribution: JsonObject,
): boolean {
  return oracle["package"] === sourceDistribution["name"]
    && oracle["version"] === sourceDistribution["version"]
    && oracle["sourceCommit"] === sourceOracle["sourceCommit"]
    && oracle["artifact"] === sourceOracle["artifact"]
    && oracle["sha256"] === sourceOracle["sha256"]
    && oracle["role"] === "black_box_test_oracle_only";
}

function validateOracleIdentity(
  oracle: JsonObject,
  sourceOracle: JsonObject,
  sourceDistribution: JsonObject,
  failures: string[],
): void {
  if (
    !reportOracleIdentityIsValid(oracle)
    || !sourceOracleIdentityIsValid(sourceOracle, sourceDistribution)
    || !oracleMatchesSourceBaseline(oracle, sourceOracle, sourceDistribution)
  ) {
    failures.push("frozen Python oracle identity differs from source baseline");
  }
}

function validateOracleArtifact(
  root: string,
  oracle: JsonObject,
  failures: string[],
): unknown {
  const oraclePath = oracle["artifact"];
  if (typeof oraclePath !== "string" || !oraclePath) {
    failures.push("frozen Python oracle is missing");
  } else if (!existsSync(repositoryPath(root, oraclePath))) {
    failures.push("frozen Python oracle is missing");
  } else if (sha256(readFileSync(repositoryPath(root, oraclePath))) !== oracle["sha256"]) {
    failures.push("frozen Python oracle digest differs");
  }
  return oraclePath;
}

function validateMigrationLedger(ledger: JsonObject, failures: string[]): void {
  if (ledger["schemaVersion"] !== 1) failures.push("migration ledger schema is invalid");
  const migrationEntries = array(ledger["entries"], "migration entries");
  if (migrationEntries.length < 1) failures.push("migration ledger is empty");
  for (const raw of migrationEntries) {
    const entry = object(raw, "migration entry");
    if (!new Set(["implemented", "retired"]).has(String(entry["status"]))) {
      failures.push(`${String(entry["source"])} remains ${String(entry["status"])}`);
    }
    if (
      entry["status"] === "implemented"
      && array(entry["implementedEvidence"], "implemented evidence").length < 1
    ) {
      failures.push(`${String(entry["source"])} lacks implemented evidence`);
    }
  }
}

function validateReportScope(report: JsonObject, failures: string[]): void {
  const scope = object(report["scope"], "report scope");
  exactKeys(
    scope,
    ["independentTypeScriptProduct", "pythonRetirement", "t54ProductionCutover"],
    "report scope",
    failures,
  );
  if (
    scope["independentTypeScriptProduct"] !== true
    || scope["t54ProductionCutover"] !== false
    || scope["pythonRetirement"] !== false
  ) failures.push("compatibility report product boundary is invalid");
}

interface CompatibilityProjectionInputs {
  acceptedDifferences: AcceptedDifferenceProjection[];
  gates: CompatibilityGateProjection[];
  knownLimitations: string[];
  nodeEngine: unknown;
  oracle: JsonObject;
  oraclePath: unknown;
  packageName: unknown;
  packageVersion: unknown;
  preservedContracts: string[];
}

function compatibilityProjection(
  inputs: CompatibilityProjectionInputs,
): CompatibilityReportProjection {
  return {
    schemaVersion: 1,
    decision: "compatible_with_documented_extensions_and_safety_corrections",
    implementation: {
      package: inputs.packageName as string,
      version: inputs.packageVersion as string,
      runtime: `node ${inputs.nodeEngine as string}`,
      pythonRuntimeRequired: false,
    },
    oracle: {
      package: inputs.oracle["package"] as string,
      version: inputs.oracle["version"] as string,
      sourceCommit: inputs.oracle["sourceCommit"] as string,
      artifact: inputs.oraclePath as string,
      sha256: inputs.oracle["sha256"] as string,
      role: "black_box_test_oracle_only",
    },
    preservedContracts: inputs.preservedContracts,
    gates: inputs.gates,
    acceptedDifferences: inputs.acceptedDifferences,
    knownLimitations: inputs.knownLimitations,
    scope: {
      independentTypeScriptProduct: true,
      t54ProductionCutover: false,
      pythonRetirement: false,
    },
  };
}

export function validateRepositoryCompatibilityReport(
  root: string,
): CompatibilityReportValidation {
  const failures: string[] = [];
  const packageJson = json(root, "packages/agent-commons/package.json");
  const report = json(root, compatibilityReportPath(packageJson));
  const baseline = json(root, "compatibility/source-baseline.json");
  const ledger = json(root, "compatibility/migration-ledger.json");
  exactKeys(
    report,
    [
      "acceptedDifferences",
      "decision",
      "gates",
      "implementation",
      "knownLimitations",
      "oracle",
      "preservedContracts",
      "schemaVersion",
      "scope",
    ],
    "compatibility report",
    failures,
  );
  const implementation = object(report["implementation"], "implementation");
  exactKeys(
    implementation,
    ["package", "pythonRuntimeRequired", "runtime", "version"],
    "implementation",
    failures,
  );
  const oracle = object(report["oracle"], "oracle");
  exactKeys(
    oracle,
    ["artifact", "package", "role", "sha256", "sourceCommit", "version"],
    "oracle",
    failures,
  );
  const sourceOracle = object(baseline["oracle"], "source oracle");
  const sourceDistribution = object(baseline["distribution"], "source distribution");
  const engines = object(packageJson["engines"], "agent-commons package engines");
  const packageName = packageJson["name"];
  const packageVersion = packageJson["version"];
  const nodeEngine = engines["node"];
  validateImplementationIdentity(
    report,
    baseline,
    implementation,
    packageName,
    packageVersion,
    nodeEngine,
    failures,
  );
  validateOracleIdentity(oracle, sourceOracle, sourceDistribution, failures);
  const oraclePath = validateOracleArtifact(root, oracle, failures);
  const preservedContracts = stringArray(
    report["preservedContracts"],
    "preserved contracts",
    failures,
  );
  const gates = checkCompatibilityGates(report["gates"], failures);
  const acceptedDifferences = checkAcceptedDifferences(
    root,
    report["acceptedDifferences"],
    failures,
  );
  const knownLimitations = stringArray(
    report["knownLimitations"],
    "known limitations",
    failures,
  );
  validateMigrationLedger(ledger, failures);
  validateReportScope(report, failures);

  if (failures.length > 0) return {failures};
  return {
    failures,
    projection: compatibilityProjection({
      packageName,
      packageVersion,
      nodeEngine,
      oracle,
      oraclePath,
      preservedContracts,
      gates,
      acceptedDifferences,
      knownLimitations,
    }),
  };
}
