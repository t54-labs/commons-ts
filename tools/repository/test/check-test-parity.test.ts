import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {checkPythonTestParity} from "../src/check-test-parity.ts";
import {defaultRepositoryRoot, repositoryPath} from "../src/repository.ts";

const temporaryDirectories: string[] = [];
const root = defaultRepositoryRoot();
const canonicalManifest = repositoryPath(root, "compatibility/python-test-parity.json");

function mutatedManifest(mutate: (manifest: Record<string, unknown>) => void): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-test-parity-"));
  temporaryDirectories.push(directory);
  const manifest = JSON.parse(readFileSync(canonicalManifest, "utf8")) as Record<string, unknown>;
  mutate(manifest);
  const path = join(directory, "manifest.json");
  writeFileSync(path, `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  return path;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("frozen Python test parity manifest", () => {
  it("binds all 43 frozen tests to live TypeScript evidence", () => {
    expect(checkPythonTestParity(root)).toEqual([]);
  });

  it("rejects a deleted or renamed Vitest case", () => {
    const path = mutatedManifest((manifest) => {
      const cases = manifest["cases"] as Array<Record<string, unknown>>;
      const evidence = cases[0]!["evidence"] as Array<Record<string, unknown>>;
      evidence[0]!["title"] = "missing TypeScript test";
    });
    expect(checkPythonTestParity(root, path)).toContainEqual(
      expect.objectContaining({rule: "evidence-title-missing"}),
    );
  });

  it("rejects a removed source case and an unproven package marker", () => {
    const path = mutatedManifest((manifest) => {
      const cases = manifest["cases"] as Array<Record<string, unknown>>;
      cases.pop();
      const artifact = cases.find(
        (entry) => entry["sourceTest"] === "test_cli_shim_stays_inside_virtual_environment",
      )!["evidence"] as Array<Record<string, unknown>>;
      artifact[0]!["marker"] = "unproven_marker";
    });
    const rules = checkPythonTestParity(root, path).map((finding) => finding.rule);
    expect(rules).toEqual(
      expect.arrayContaining([
        "evidence-marker-missing",
        "source-case-count",
        "source-case-digest",
      ]),
    );
  });
});
