import {readFileSync} from "node:fs";
import {isDeepStrictEqual} from "node:util";
import {
  measureMaintainability,
  measuredPath,
  productionFileLineLimit,
  productionFunctionComplexityLimit,
  productionFunctionLineLimit,
  testFileLineLimit,
  testFunctionComplexityLimit,
  testFunctionLineLimit,
  type FunctionAllowance,
  type FunctionMetric,
  type MaintainabilityBaseline,
  type MaintainabilityFinding,
  type MetricAllowance,
  type SourceMetrics,
} from "./maintainability-metrics.ts";
import {repositoryPath} from "./repository.ts";

function codepointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function thresholds(): MaintainabilityBaseline["thresholds"] {
  return {
    production_file_lines: productionFileLineLimit,
    production_function_complexity: productionFunctionComplexityLimit,
    production_function_lines: productionFunctionLineLimit,
    test_file_lines: testFileLineLimit,
    test_function_complexity: testFunctionComplexityLimit,
    test_function_lines: testFunctionLineLimit,
  };
}

function exceptionalFunctions(metric: SourceMetrics): Record<string, FunctionAllowance> {
  const lineLimit = metric.test ? testFunctionLineLimit : productionFunctionLineLimit;
  const complexityLimit = metric.test
    ? testFunctionComplexityLimit
    : productionFunctionComplexityLimit;
  const entries: Array<[string, FunctionAllowance]> = [];
  for (const candidate of metric.functions) {
    const allowance: FunctionAllowance = {};
    if (candidate.lines > lineLimit) allowance.function_lines = candidate.lines;
    if (candidate.complexity > complexityLimit) allowance.complexity = candidate.complexity;
    if (Object.keys(allowance).length > 0) entries.push([candidate.id, allowance]);
  }
  return Object.fromEntries(entries);
}

export function createMaintainabilityBaseline(metrics: readonly SourceMetrics[]): MaintainabilityBaseline {
  const entries: Array<[string, MetricAllowance]> = [];
  for (const metric of metrics) {
    const allowance: MetricAllowance = {};
    const lineLimit = metric.test ? testFileLineLimit : productionFileLineLimit;
    if (metric.lines > lineLimit) allowance.lines = metric.lines;
    const functions = exceptionalFunctions(metric);
    if (Object.keys(functions).length > 0) allowance.functions = functions;
    if (Object.keys(allowance).length > 0) entries.push([metric.path, allowance]);
  }
  return {schema_version: 1, thresholds: thresholds(), exceptions: Object.fromEntries(entries)};
}

function parseInteger(
  value: unknown,
  label: string,
  path: string,
  findings: MaintainabilityFinding[],
): number | null {
  if (!Number.isSafeInteger(value) || Number(value) < 0) {
    findings.push({detail: `${label} must be a non-negative integer`, path, rule: "baseline-invalid"});
    return null;
  }
  return Number(value);
}

function parseFunctionAllowance(
  value: unknown,
  path: string,
  functionId: string,
  findings: MaintainabilityFinding[],
): FunctionAllowance {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    findings.push({
      detail: "baseline function exception must be an object",
      function: functionId,
      path,
      rule: "baseline-invalid",
    });
    return {};
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (key !== "complexity" && key !== "function_lines") {
      findings.push({
        detail: `baseline function exception has unknown metric: ${key}`,
        function: functionId,
        path,
        rule: "baseline-invalid",
      });
    }
  }
  const result: FunctionAllowance = {};
  if (object["complexity"] !== undefined) {
    const complexity = parseInteger(object["complexity"], "complexity", path, findings);
    if (complexity !== null) result.complexity = complexity;
  }
  if (object["function_lines"] !== undefined) {
    const lines = parseInteger(object["function_lines"], "function_lines", path, findings);
    if (lines !== null) result.function_lines = lines;
  }
  if (Object.keys(result).length === 0) {
    findings.push({
      detail: "baseline function exception has no measured metrics",
      function: functionId,
      path,
      rule: "baseline-invalid",
    });
  }
  return result;
}

function parseAllowance(value: unknown, path: string, findings: MaintainabilityFinding[]): MetricAllowance {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    findings.push({detail: "baseline exception must be an object", path, rule: "baseline-invalid"});
    return {};
  }
  const object = value as Record<string, unknown>;
  for (const key of Object.keys(object)) {
    if (key !== "functions" && key !== "lines") {
      findings.push({detail: `baseline exception has unknown metric: ${key}`, path, rule: "baseline-invalid"});
    }
  }
  const result: MetricAllowance = {};
  if (object["lines"] !== undefined) {
    const lines = parseInteger(object["lines"], "lines", path, findings);
    if (lines !== null) result.lines = lines;
  }
  if (object["functions"] !== undefined) {
    const functionsValue = object["functions"];
    if (typeof functionsValue !== "object" || functionsValue === null || Array.isArray(functionsValue)) {
      findings.push({detail: "baseline functions must be an object", path, rule: "baseline-invalid"});
    } else {
      const functions = Object.fromEntries(
        Object.keys(functionsValue).sort(codepointCompare).map((functionId) => [
          functionId,
          parseFunctionAllowance(
            (functionsValue as Record<string, unknown>)[functionId],
            path,
            functionId,
            findings,
          ),
        ]),
      );
      if (Object.keys(functions).length === 0) {
        findings.push({detail: "baseline functions must not be empty", path, rule: "baseline-invalid"});
      } else {
        result.functions = functions;
      }
    }
  }
  if (Object.keys(result).length === 0) {
    findings.push({detail: "baseline exception has no measured metrics", path, rule: "baseline-invalid"});
  }
  return result;
}

function readBaseline(path: string): {baseline: MaintainabilityBaseline | null; findings: MaintainabilityFinding[]} {
  const findings: MaintainabilityFinding[] = [];
  let value: unknown;
  try {
    value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  } catch (error: unknown) {
    return {
      baseline: null,
      findings: [{
        detail: error instanceof Error ? error.message : String(error),
        path,
        rule: "baseline-invalid",
      }],
    };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return {baseline: null, findings: [{detail: "baseline must be an object", path, rule: "baseline-invalid"}]};
  }
  const object = value as Record<string, unknown>;
  const topLevelKeys = Object.keys(object).sort(codepointCompare);
  if (!isDeepStrictEqual(topLevelKeys, ["exceptions", "schema_version", "thresholds"])) {
    findings.push({detail: "baseline has unexpected or missing top-level fields", path, rule: "baseline-invalid"});
  }
  if (object["schema_version"] !== 1) {
    findings.push({detail: "baseline schema_version must equal 1", path, rule: "baseline-invalid"});
  }
  if (!isDeepStrictEqual(object["thresholds"], thresholds())) {
    findings.push({detail: "baseline thresholds differ from the checker policy", path, rule: "baseline-invalid"});
  }
  const rawExceptions = object["exceptions"];
  if (typeof rawExceptions !== "object" || rawExceptions === null || Array.isArray(rawExceptions)) {
    findings.push({detail: "baseline exceptions must be an object", path, rule: "baseline-invalid"});
    return {baseline: null, findings};
  }
  const entries: Array<[string, MetricAllowance]> = [];
  for (const exceptionPath of Object.keys(rawExceptions).sort(codepointCompare)) {
    if (
      !measuredPath(exceptionPath)
      || exceptionPath.startsWith("/")
      || exceptionPath.includes("\\")
      || exceptionPath.split("/").some((segment) => !segment || segment === "." || segment === "..")
    ) {
      findings.push({detail: "baseline exception path is unsafe or unmeasured", path: exceptionPath, rule: "baseline-invalid"});
      continue;
    }
    entries.push([
      exceptionPath,
      parseAllowance(
        (rawExceptions as Record<string, unknown>)[exceptionPath],
        exceptionPath,
        findings,
      ),
    ]);
  }
  return {
    baseline: {
      schema_version: 1,
      thresholds: thresholds(),
      exceptions: Object.fromEntries(entries),
    },
    findings,
  };
}

function compareFileLines(
  findings: MaintainabilityFinding[],
  metric: SourceMetrics,
  allowed: number | undefined,
): void {
  const limit = metric.test ? testFileLineLimit : productionFileLineLimit;
  if (metric.lines <= limit) {
    if (allowed !== undefined) {
      findings.push({
        actual: metric.lines,
        allowed,
        detail: "file length no longer needs a baseline exception",
        path: metric.path,
        rule: "stale-baseline",
      });
    }
    return;
  }
  if (allowed === undefined) {
    findings.push({
      actual: metric.lines,
      allowed: limit,
      detail: "file length exceeds the review threshold",
      path: metric.path,
      rule: "source-too-large",
    });
  } else if (metric.lines !== allowed) {
    findings.push({
      actual: metric.lines,
      allowed,
      detail: metric.lines > allowed
        ? "file length grew beyond its reviewed baseline"
        : "file length improved; update the baseline to lock in the reduction",
      path: metric.path,
      rule: "baseline-drift",
    });
  }
}

function compareFunctionValue(
  findings: MaintainabilityFinding[],
  metric: SourceMetrics,
  candidate: FunctionMetric,
  label: string,
  actual: number,
  limit: number,
  allowed: number | undefined,
  rule: "function-complexity" | "function-lines",
): void {
  if (actual <= limit) {
    if (allowed !== undefined) {
      findings.push({
        actual,
        allowed,
        detail: `${label} no longer needs a baseline exception`,
        function: candidate.id,
        line: candidate.line,
        path: metric.path,
        rule: "stale-baseline",
      });
    }
    return;
  }
  if (allowed === undefined) {
    findings.push({
      actual,
      allowed: limit,
      detail: `${label} exceeds the review threshold`,
      function: candidate.id,
      line: candidate.line,
      path: metric.path,
      rule,
    });
  } else if (actual !== allowed) {
    findings.push({
      actual,
      allowed,
      detail: actual > allowed
        ? `${label} grew beyond its reviewed baseline`
        : `${label} improved; update the baseline to lock in the reduction`,
      function: candidate.id,
      line: candidate.line,
      path: metric.path,
      rule: "baseline-drift",
    });
  }
}

export function checkMaintainability(
  root: string,
  baselinePath = repositoryPath(root, "tools/repository/maintainability-baseline.json"),
): MaintainabilityFinding[] {
  const measured = measureMaintainability(root);
  const parsed = readBaseline(baselinePath);
  const findings = [...measured.findings, ...parsed.findings];
  if (!parsed.baseline) return findings;
  const metricsByPath = new Map(measured.metrics.map((metric) => [metric.path, metric]));
  for (const path of Object.keys(parsed.baseline.exceptions)) {
    if (!metricsByPath.has(path)) {
      findings.push({detail: "baseline references a missing or unmeasured file", path, rule: "stale-baseline"});
    }
  }
  for (const metric of measured.metrics) {
    const allowance = parsed.baseline.exceptions[metric.path] ?? {};
    compareFileLines(findings, metric, allowance.lines);
    const functionsById = new Map(metric.functions.map((candidate) => [candidate.id, candidate]));
    for (const functionId of Object.keys(allowance.functions ?? {})) {
      if (!functionsById.has(functionId)) {
        findings.push({
          detail: "baseline references a missing function",
          function: functionId,
          path: metric.path,
          rule: "stale-baseline",
        });
      }
    }
    const lineLimit = metric.test ? testFunctionLineLimit : productionFunctionLineLimit;
    const complexityLimit = metric.test
      ? testFunctionComplexityLimit
      : productionFunctionComplexityLimit;
    for (const candidate of metric.functions) {
      const functionAllowance = allowance.functions?.[candidate.id] ?? {};
      compareFunctionValue(
        findings,
        metric,
        candidate,
        "function length",
        candidate.lines,
        lineLimit,
        functionAllowance.function_lines,
        "function-lines",
      );
      compareFunctionValue(
        findings,
        metric,
        candidate,
        "function complexity",
        candidate.complexity,
        complexityLimit,
        functionAllowance.complexity,
        "function-complexity",
      );
    }
  }
  return findings.sort((left, right) => codepointCompare(
    `${left.path}\0${left.function ?? ""}\0${left.rule}\0${left.detail}`,
    `${right.path}\0${right.function ?? ""}\0${right.rule}\0${right.detail}`,
  ));
}
