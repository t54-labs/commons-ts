import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {
  checkMaintainability,
  createMaintainabilityBaseline,
} from "./maintainability-baseline.ts";
import {measureMaintainability} from "./maintainability-metrics.ts";
import {defaultRepositoryRoot, repositoryPath} from "./repository.ts";

export {
  checkMaintainability,
  createMaintainabilityBaseline,
} from "./maintainability-baseline.ts";
export {
  measureMaintainability,
  type FunctionMetric,
  type MaintainabilityBaseline,
  type MaintainabilityFinding,
  type SourceMetrics,
} from "./maintainability-metrics.ts";

function main(): void {
  const {values} = parseArgs({
    options: {
      baseline: {type: "string"},
      json: {type: "boolean", default: false},
      "print-baseline": {type: "boolean", default: false},
      root: {type: "string"},
    },
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const baselinePath = resolve(
    values.baseline ?? repositoryPath(root, "tools/repository/maintainability-baseline.json"),
  );
  if (values["print-baseline"]) {
    const measured = measureMaintainability(root);
    if (measured.findings.length > 0) {
      throw new Error(`cannot create baseline: ${measured.findings[0]?.detail ?? "source parse failed"}`);
    }
    process.stdout.write(`${JSON.stringify(createMaintainabilityBaseline(measured.metrics), null, 2)}\n`);
    return;
  }
  const findings = checkMaintainability(root, baselinePath);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({findings}, null, 2)}\n`);
  } else if (findings.length === 0) {
    process.stdout.write("Maintainability ratchet checks passed.\n");
  } else {
    for (const finding of findings) {
      const location = finding.line === undefined ? finding.path : `${finding.path}:${String(finding.line)}`;
      const functionLabel = finding.function ? ` [${finding.function}]` : "";
      const metrics = finding.actual === undefined
        ? ""
        : ` (actual ${String(finding.actual)}, allowed ${String(finding.allowed)})`;
      process.stderr.write(
        `ERROR: ${location}${functionLabel}: ${finding.rule}: ${finding.detail}${metrics}\n`,
      );
    }
  }
  if (findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
