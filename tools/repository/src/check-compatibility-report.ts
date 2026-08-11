import {existsSync, readFileSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {defaultRepositoryRoot, repositoryPath, sha256} from "./repository.ts";

type JsonObject = Record<string, unknown>;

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

function compatibilityReportPath(packageJson: JsonObject): string {
  const version = packageJson["version"];
  if (typeof version !== "string" || !packageVersionPattern.test(version)) {
    throw new Error("agent-commons package version must be valid semantic version");
  }
  return `compatibility/reports/typescript-${version}.json`;
}

function checkCompatibilityGates(value: unknown, failures: string[]): void {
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
}

export function checkCompatibilityReport(root: string): string[] {
  const failures: string[] = [];
  const packageJson = json(root, "packages/agent-commons/package.json");
  const report = json(root, compatibilityReportPath(packageJson));
  const baseline = json(root, "compatibility/source-baseline.json");
  const ledger = json(root, "compatibility/migration-ledger.json");
  const implementation = object(report["implementation"], "implementation");
  const oracle = object(report["oracle"], "oracle");
  const sourceOracle = object(baseline["oracle"], "source oracle");
  const sourceDistribution = object(baseline["distribution"], "source distribution");
  if (
    report["schemaVersion"] !== 1
    || implementation["package"] !== packageJson["name"]
    || implementation["version"] !== packageJson["version"]
    || implementation["pythonRuntimeRequired"] !== false
  ) failures.push("implementation identity differs from the current package");
  if (
    oracle["version"] !== sourceDistribution["version"]
    || oracle["sourceCommit"] !== sourceOracle["sourceCommit"]
    || oracle["artifact"] !== sourceOracle["artifact"]
    || oracle["sha256"] !== sourceOracle["sha256"]
  ) failures.push("frozen Python oracle identity differs from source baseline");
  const oraclePath = String(oracle["artifact"] ?? "");
  if (!existsSync(repositoryPath(root, oraclePath))) failures.push("frozen Python oracle is missing");
  else if (sha256(readFileSync(repositoryPath(root, oraclePath))) !== oracle["sha256"]) {
    failures.push("frozen Python oracle digest differs");
  }
  const differences = array(report["acceptedDifferences"], "accepted differences");
  const differenceIds = new Set<string>();
  for (const raw of differences) {
    const difference = object(raw, "accepted difference");
    const id = String(difference["id"] ?? "");
    if (!id || differenceIds.has(id)) failures.push("accepted difference IDs must be unique");
    differenceIds.add(id);
    for (const field of ["adr", "migrationNote"] as const) {
      const path = String(difference[field] ?? "");
      if (!path || !existsSync(repositoryPath(root, path))) {
        failures.push(`${id || "difference"} has a missing ${field}`);
      }
    }
    if (!difference["classification"] || !difference["versionDecision"]) {
      failures.push(`${id || "difference"} lacks classification or version decision`);
    }
  }
  if (differences.length < 1) failures.push("accepted difference ledger is empty");
  for (const raw of array(ledger["entries"], "migration entries")) {
    const entry = object(raw, "migration entry");
    if (!new Set(["implemented", "retired"]).has(String(entry["status"]))) {
      failures.push(`${String(entry["source"])} remains ${String(entry["status"])}`);
    }
    if (entry["status"] === "implemented" && array(entry["implementedEvidence"], "implemented evidence").length < 1) {
      failures.push(`${String(entry["source"])} lacks implemented evidence`);
    }
  }
  const scope = object(report["scope"], "report scope");
  if (
    scope["independentTypeScriptProduct"] !== true
    || scope["t54ProductionCutover"] !== false
    || scope["pythonRetirement"] !== false
  ) failures.push("compatibility report product boundary is invalid");
  checkCompatibilityGates(report["gates"], failures);
  return failures;
}

async function main(): Promise<void> {
  const root = defaultRepositoryRoot();
  const failures = checkCompatibilityReport(root);
  if (failures.length > 0) {
    for (const failure of failures) process.stderr.write(`ERROR: ${failure}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write("Final TypeScript compatibility report passed.\n");
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await main();
}
