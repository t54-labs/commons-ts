import {createHash} from "node:crypto";
import {existsSync, lstatSync, readFileSync, realpathSync} from "node:fs";
import {relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {parse} from "@babel/parser";
import {defaultRepositoryRoot, repositoryPath} from "./repository.ts";

const manifestPath = "compatibility/python-test-parity.json";
const expectedCommit = "88fafd0063ecfb66eb8230ffeafa5cbefa2df353";
const expectedCaseCount = 43;
const expectedCaseSetSha256 = "33053676eef46733a7edc26d9fd376c6dc773b56f407c44a8156c0e8e15b794a";
const expectedSuites = new Map([
  [
    "tests/test_commons_core.py",
    {
      sha256: "19c680d2af7881ceaa599309e6b121d3cf795f9a71e20f2df1777ab0b05b2745",
      testCount: 41,
    },
  ],
  [
    "tests/test_release_artifacts.py",
    {
      sha256: "8edc27745b9b92d4189cb11bbfa41effa95bd38ae40fdbba193b359c2ecec449",
      testCount: 2,
    },
  ],
]);

export interface TestParityFinding {
  detail: string;
  path: string;
  rule:
    | "duplicate-source-case"
    | "evidence-kind-invalid"
    | "evidence-marker-missing"
    | "evidence-path-invalid"
    | "evidence-title-missing"
    | "manifest-invalid"
    | "rationale-incomplete"
    | "source-case-count"
    | "source-case-digest"
    | "source-commit-drift"
    | "source-suite-drift";
}

interface ParitySuite {
  path: string;
  sha256: string;
  testCount: number;
}

interface VitestEvidence {
  kind: "vitest";
  path: string;
  title: string;
}

interface ArtifactEvidence {
  kind: "artifact-gate";
  marker: string;
  path: string;
}

interface ParityCase {
  coverage: "consolidated" | "equivalent" | "superseded";
  evidence: Array<ArtifactEvidence | VitestEvidence>;
  rationale: string;
  sourceFile: string;
  sourceTest: string;
}

interface ParityManifest {
  cases: ParityCase[];
  schemaVersion: number;
  source: {
    caseSetSha256: string;
    commit: string;
    suites: ParitySuite[];
  };
}

interface SourceEvidence {
  artifactMarkers: Set<string>;
  testTitles: Set<string>;
}

function codepointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function caseSetSha256(cases: readonly ParityCase[]): string {
  const canonical = cases
    .map((entry) => `${entry.sourceFile}\0${entry.sourceTest}\n`)
    .sort(codepointCompare)
    .join("");
  return createHash("sha256").update(canonical).digest("hex");
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseManifest(path: string): ParityManifest | null {
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!isObject(value) || !isObject(value["source"]) || !Array.isArray(value["cases"])) {
    return null;
  }
  const source = value["source"];
  if (!Array.isArray(source["suites"])) return null;
  return value as unknown as ParityManifest;
}

function node(value: unknown): Record<string, unknown> | null {
  return isObject(value) && typeof value["type"] === "string" ? value : null;
}

function nodeName(value: unknown): string | null {
  const candidate = node(value);
  if (!candidate) return null;
  if (candidate["type"] === "Identifier" && typeof candidate["name"] === "string") {
    return candidate["name"];
  }
  if (
    ["NumericLiteral", "StringLiteral"].includes(String(candidate["type"])) &&
    ["number", "string"].includes(typeof candidate["value"])
  ) {
    return String(candidate["value"]);
  }
  return null;
}

function callIsVitestCase(value: unknown): boolean {
  const expression = node(value);
  if (!expression) return false;
  const direct = nodeName(expression);
  if (direct === "it" || direct === "test") return true;
  if (expression["type"] !== "CallExpression") return false;
  const member = node(expression["callee"]);
  if (!member || member["type"] !== "MemberExpression") return false;
  const owner = nodeName(member["object"]);
  return (owner === "it" || owner === "test") && nodeName(member["property"]) === "each";
}

function inspectSource(path: string): SourceEvidence {
  const source = parse(readFileSync(path, "utf8"), {
    plugins: path.endsWith(".ts") ? ["typescript"] : [],
    sourceFilename: path,
    sourceType: "module",
  });
  const evidence: SourceEvidence = {artifactMarkers: new Set(), testTitles: new Set()};
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    if (!isObject(value) || seen.has(value)) return;
    seen.add(value);
    if (
      value["type"] === "CallExpression" &&
      callIsVitestCase(value["callee"]) &&
      Array.isArray(value["arguments"])
    ) {
      const first = node(value["arguments"][0]);
      if (first?.["type"] === "StringLiteral" && typeof first["value"] === "string") {
        evidence.testTitles.add(first["value"]);
      }
    }
    if (value["type"] === "ObjectProperty") {
      const name = nodeName(value["key"]);
      if (name) evidence.artifactMarkers.add(name);
    }
    for (const child of Object.values(value)) visit(child);
  };
  visit(source);
  return evidence;
}

function evidencePath(root: string, path: string): string | null {
  const absolute = resolve(root, path);
  const relation = relative(root, absolute);
  if (relation === ".." || relation.startsWith(`..${sep}`) || !existsSync(absolute)) return null;
  if (!lstatSync(absolute).isFile() || lstatSync(absolute).isSymbolicLink()) return null;
  const real = realpathSync(absolute);
  const realRelation = relative(root, real);
  if (realRelation === ".." || realRelation.startsWith(`..${sep}`)) return null;
  return real;
}

export function checkPythonTestParity(
  root: string,
  selectedManifestPath = repositoryPath(root, manifestPath),
): TestParityFinding[] {
  const normalizedRoot = realpathSync(resolve(root));
  const findings: TestParityFinding[] = [];
  const add = (finding: TestParityFinding): void => {
    findings.push(finding);
  };
  const manifest = parseManifest(selectedManifestPath);
  if (!manifest || manifest.schemaVersion !== 1) {
    return [{path: manifestPath, rule: "manifest-invalid", detail: "expected schemaVersion 1"}];
  }
  if (manifest.source.commit !== expectedCommit) {
    add({path: manifestPath, rule: "source-commit-drift", detail: "frozen commit changed"});
  }
  if (manifest.cases.length !== expectedCaseCount) {
    add({
      path: manifestPath,
      rule: "source-case-count",
      detail: `expected ${expectedCaseCount}, observed ${manifest.cases.length}`,
    });
  }
  const digest = caseSetSha256(manifest.cases);
  if (
    manifest.source.caseSetSha256 !== expectedCaseSetSha256 ||
    digest !== expectedCaseSetSha256
  ) {
    add({path: manifestPath, rule: "source-case-digest", detail: `observed ${digest}`});
  }

  const observedSuites = new Map(manifest.source.suites.map((suite) => [suite.path, suite]));
  for (const [path, expected] of expectedSuites) {
    const observed = observedSuites.get(path);
    if (
      !observed ||
      observed.sha256 !== expected.sha256 ||
      observed.testCount !== expected.testCount
    ) {
      add({path: manifestPath, rule: "source-suite-drift", detail: path});
    }
  }
  for (const path of observedSuites.keys()) {
    if (!expectedSuites.has(path)) {
      add({path: manifestPath, rule: "source-suite-drift", detail: `unexpected ${path}`});
    }
  }

  const seenCases = new Set<string>();
  const observedCounts = new Map<string, number>();
  const sourceCache = new Map<string, SourceEvidence>();
  for (const entry of manifest.cases) {
    const key = `${entry.sourceFile}\0${entry.sourceTest}`;
    if (seenCases.has(key)) {
      add({path: manifestPath, rule: "duplicate-source-case", detail: entry.sourceTest});
    }
    seenCases.add(key);
    observedCounts.set(entry.sourceFile, (observedCounts.get(entry.sourceFile) ?? 0) + 1);
    if (
      !expectedSuites.has(entry.sourceFile) ||
      !/^test_[a-z0-9_]+$/u.test(entry.sourceTest)
    ) {
      add({path: manifestPath, rule: "manifest-invalid", detail: key});
    }
    if (
      !["consolidated", "equivalent", "superseded"].includes(entry.coverage) ||
      !Array.isArray(entry.evidence) ||
      entry.evidence.length === 0
    ) {
      add({path: manifestPath, rule: "manifest-invalid", detail: entry.sourceTest});
      continue;
    }
    if (typeof entry.rationale !== "string" || entry.rationale.trim().length < 40) {
      add({path: manifestPath, rule: "rationale-incomplete", detail: entry.sourceTest});
    }
    for (const evidence of entry.evidence) {
      if (!isObject(evidence) || typeof evidence["path"] !== "string") {
        add({path: manifestPath, rule: "evidence-kind-invalid", detail: entry.sourceTest});
        continue;
      }
      const path = evidence["path"];
      const absolute = evidencePath(normalizedRoot, path);
      if (!absolute) {
        add({path, rule: "evidence-path-invalid", detail: entry.sourceTest});
        continue;
      }
      let inspected = sourceCache.get(absolute);
      if (!inspected) {
        inspected = inspectSource(absolute);
        sourceCache.set(absolute, inspected);
      }
      if (evidence["kind"] === "vitest" && typeof evidence["title"] === "string") {
        if (!inspected.testTitles.has(evidence["title"])) {
          add({
            path,
            rule: "evidence-title-missing",
            detail: `${entry.sourceTest}: ${evidence["title"]}`,
          });
        }
      } else if (
        evidence["kind"] === "artifact-gate" &&
        typeof evidence["marker"] === "string"
      ) {
        if (!inspected.artifactMarkers.has(evidence["marker"])) {
          add({
            path,
            rule: "evidence-marker-missing",
            detail: `${entry.sourceTest}: ${evidence["marker"]}`,
          });
        }
      } else {
        add({path, rule: "evidence-kind-invalid", detail: entry.sourceTest});
      }
    }
  }
  for (const [path, expected] of expectedSuites) {
    if ((observedCounts.get(path) ?? 0) !== expected.testCount) {
      add({
        path: manifestPath,
        rule: "source-case-count",
        detail: `${path}: expected ${expected.testCount}, observed ${observedCounts.get(path) ?? 0}`,
      });
    }
  }
  return findings.sort((left, right) =>
    codepointCompare(
      `${left.path}\0${left.rule}\0${left.detail}`,
      `${right.path}\0${right.rule}\0${right.detail}`,
    ),
  );
}

function main(): void {
  const {values} = parseArgs({
    options: {
      json: {type: "boolean", default: false},
      manifest: {type: "string"},
      root: {type: "string"},
    },
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const findings = checkPythonTestParity(
    root,
    values.manifest ? resolve(values.manifest) : repositoryPath(root, manifestPath),
  );
  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({findings, legacy_test_count: expectedCaseCount}, null, 2)}\n`,
    );
  } else if (findings.length === 0) {
    process.stdout.write(`Python-to-TypeScript parity checks passed (${expectedCaseCount} cases).\n`);
  } else {
    for (const finding of findings) {
      process.stderr.write(
        `ERROR: ${JSON.stringify(finding.path)}: ${finding.rule}: ${finding.detail}\n`,
      );
    }
  }
  if (findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
