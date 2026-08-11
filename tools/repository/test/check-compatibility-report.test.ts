import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {checkCompatibilityReport} from "../src/check-compatibility-report.ts";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const directories: string[] = [];

interface CompatibilityReport {
  acceptedDifferences: Array<Record<string, unknown>>;
  gates: unknown[];
  implementation: Record<string, unknown>;
}

function copyRepository(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-compatibility-report-test-"));
  directories.push(root);
  for (const path of ["compatibility", "docs", "packages/agent-commons/package.json"]) {
    const destination = join(root, path);
    mkdirSync(resolve(destination, ".."), {recursive: true});
    cpSync(resolve(repositoryRoot, path), destination, {recursive: true});
  }
  return root;
}

function currentPackageVersion(root: string): string {
  const packageJson = JSON.parse(
    readFileSync(join(root, "packages/agent-commons/package.json"), "utf8"),
  ) as {version: unknown};
  if (typeof packageJson.version !== "string") throw new Error("fixture package version is invalid");
  return packageJson.version;
}

function currentReportPath(root: string): string {
  return join(root, `compatibility/reports/typescript-${currentPackageVersion(root)}.json`);
}

function mutateReport(root: string, mutate: (report: CompatibilityReport) => void): void {
  const path = currentReportPath(root);
  const report = JSON.parse(readFileSync(path, "utf8")) as CompatibilityReport;
  mutate(report);
  writeFileSync(path, `${JSON.stringify(report, null, 2)}\n`);
}

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, {force: true, recursive: true});
});

describe("final compatibility report", () => {
  it("accepts the complete report and closed migration ledger", () => {
    expect(checkCompatibilityReport(repositoryRoot)).toEqual([]);
  });

  it("selects the report matching an arbitrary valid package version", () => {
    const root = copyRepository();
    const originalReportPath = currentReportPath(root);
    const packagePath = join(root, "packages/agent-commons/package.json");
    const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>;
    const report = JSON.parse(readFileSync(originalReportPath, "utf8")) as CompatibilityReport;
    const version = "7.8.9-preview.4+fixture";
    packageJson["version"] = version;
    report.implementation["version"] = version;
    writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);
    writeFileSync(originalReportPath, `${JSON.stringify(report, null, 2)}\n`);
    renameSync(
      originalReportPath,
      join(root, `compatibility/reports/typescript-${version}.json`),
    );

    expect(checkCompatibilityReport(root)).toEqual([]);
  });

  it("rejects an unsafe package version before constructing a report path", () => {
    const root = copyRepository();
    const packagePath = join(root, "packages/agent-commons/package.json");
    const packageJson = JSON.parse(readFileSync(packagePath, "utf8")) as Record<string, unknown>;
    packageJson["version"] = "../../outside";
    writeFileSync(packagePath, `${JSON.stringify(packageJson, null, 2)}\n`);

    expect(() => checkCompatibilityReport(root)).toThrow("must be valid semantic version");
  });

  it("rejects a reopened migration and undocumented difference", () => {
    const root = copyRepository();
    const ledgerPath = join(root, "compatibility/migration-ledger.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {entries: Array<Record<string, unknown>>};
    const first = ledger.entries[0];
    if (!first) throw new Error("fixture ledger is empty");
    first["status"] = "pending";
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    mutateReport(root, (report) => {
      const difference = report.acceptedDifferences[0];
      if (!difference) throw new Error("fixture difference ledger is empty");
      difference["adr"] = "docs/adr/missing.md";
    });
    expect(checkCompatibilityReport(root)).toEqual(expect.arrayContaining([
      expect.stringContaining("remains pending"),
      expect.stringContaining("missing adr"),
    ]));
  });

  it("rejects four arbitrary objects in place of the required gates", () => {
    const root = copyRepository();
    mutateReport(root, (report) => {
      report.gates = [{}, {}, {}, {}];
    });

    const failures = checkCompatibilityReport(root);
    expect(failures.filter((failure) => failure.includes("invalid ID"))).toHaveLength(4);
    expect(failures).toEqual(expect.arrayContaining([
      expect.stringContaining("omits required executable gate: frozen-cli-process-matrix"),
      expect.stringContaining("omits required executable gate: exact-artifact-runtime"),
    ]));
  });

  it("rejects a missing required gate", () => {
    const root = copyRepository();
    mutateReport(root, (report) => {
      report.gates = report.gates.filter(
        (gate) => (gate as Record<string, unknown>)["id"] !== "python-test-parity",
      );
    });

    expect(checkCompatibilityReport(root)).toEqual(expect.arrayContaining([
      expect.stringContaining("must contain exactly 4 executable gates"),
      expect.stringContaining("omits required executable gate: python-test-parity"),
    ]));
  });

  it("rejects duplicate IDs and the gate displaced by the duplicate", () => {
    const root = copyRepository();
    mutateReport(root, (report) => {
      report.gates[3] = structuredClone(report.gates[0]);
    });

    expect(checkCompatibilityReport(root)).toEqual(expect.arrayContaining([
      expect.stringContaining("gate ID is duplicated: frozen-cli-process-matrix"),
      expect.stringContaining("omits required executable gate: exact-artifact-runtime"),
    ]));
  });

  it("rejects malformed gate objects and missing coverage evidence", () => {
    const root = copyRepository();
    mutateReport(root, (report) => {
      report.gates[0] = null;
      const parityGate = report.gates[1] as Record<string, unknown>;
      delete parityGate["coverage"];
    });

    expect(checkCompatibilityReport(root)).toEqual(expect.arrayContaining([
      expect.stringContaining("compatibility gate 1 must be an object"),
      expect.stringContaining("python-test-parity coverage differs from the required compatibility evidence"),
      expect.stringContaining("omits required executable gate: frozen-cli-process-matrix"),
    ]));
  });

  it("rejects command drift and arbitrary gate substitution", () => {
    const root = copyRepository();
    mutateReport(root, (report) => {
      const processGate = report.gates[0] as Record<string, unknown>;
      processGate["command"] = "npm run test:gate:m7 -- --allow-skips";
      const runtimeGate = report.gates[3] as Record<string, unknown>;
      runtimeGate["id"] = "replacement-runtime-gate";
    });

    expect(checkCompatibilityReport(root)).toEqual(expect.arrayContaining([
      expect.stringContaining("frozen-cli-process-matrix command differs from the required executable gate"),
      expect.stringContaining("contains an unexpected gate: replacement-runtime-gate"),
      expect.stringContaining("omits required executable gate: exact-artifact-runtime"),
    ]));
  });
});
