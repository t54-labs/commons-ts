import {cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {checkCompatibilityReport} from "../src/check-compatibility-report.ts";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const directories: string[] = [];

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

afterEach(() => {
  for (const directory of directories.splice(0)) rmSync(directory, {force: true, recursive: true});
});

describe("final compatibility report", () => {
  it("accepts the complete report and closed migration ledger", () => {
    expect(checkCompatibilityReport(repositoryRoot)).toEqual([]);
  });

  it("rejects a reopened migration and undocumented difference", () => {
    const root = copyRepository();
    const ledgerPath = join(root, "compatibility/migration-ledger.json");
    const ledger = JSON.parse(readFileSync(ledgerPath, "utf8")) as {entries: Array<Record<string, unknown>>};
    const first = ledger.entries[0];
    if (!first) throw new Error("fixture ledger is empty");
    first["status"] = "pending";
    writeFileSync(ledgerPath, `${JSON.stringify(ledger, null, 2)}\n`);
    const reportPath = join(root, "compatibility/reports/typescript-0.5.0-alpha.1.json");
    const report = JSON.parse(readFileSync(reportPath, "utf8")) as {acceptedDifferences: Array<Record<string, unknown>>};
    const difference = report.acceptedDifferences[0];
    if (!difference) throw new Error("fixture difference ledger is empty");
    difference["adr"] = "docs/adr/missing.md";
    writeFileSync(reportPath, `${JSON.stringify(report, null, 2)}\n`);
    expect(checkCompatibilityReport(root)).toEqual(expect.arrayContaining([
      expect.stringContaining("remains pending"),
      expect.stringContaining("missing adr"),
    ]));
  });
});
