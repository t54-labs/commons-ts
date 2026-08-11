import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {validateRepositoryCompatibilityReport} from "./compatibility-report.ts";
import {defaultRepositoryRoot} from "./repository.ts";

export function checkCompatibilityReport(root: string): string[] {
  return validateRepositoryCompatibilityReport(root).failures;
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
