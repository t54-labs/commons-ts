import {spawnSync} from "node:child_process";
import {existsSync} from "node:fs";
import {createRequire} from "node:module";
import {dirname, resolve} from "node:path";
import {fileURLToPath} from "node:url";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const require = createRequire(import.meta.url);
const vitestEntrypoint = resolve(dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const processIntegrationTests = [
  "test/runtime-recovery-process.test.ts",
  "test/guarded-command-process.test.ts",
  "test/daemon-process.test.ts",
  "test/daemon-subscription-process.test.ts",
  "test/guarded-remote-process.test.ts",
  "test/inbox-stream-durability.test.ts",
  "test/authenticated-codex-host-runner.test.ts",
];

for (const testPath of processIntegrationTests) {
  if (!existsSync(resolve(packageRoot, testPath))) {
    throw new Error(`process integration test does not exist: ${testPath}`);
  }
}

function run(label, arguments_) {
  process.stdout.write(`\n[agent-commons] ${label}\n`);
  const result = spawnSync(process.execPath, [vitestEntrypoint, ...arguments_], {
    cwd: packageRoot,
    env: process.env,
    stdio: "inherit",
  });
  if (result.error) throw result.error;
  if (result.status !== 0) process.exit(result.status ?? 1);
}

run("serialized real-process integration tests", [
  "run",
  "--no-file-parallelism",
  ...processIntegrationTests,
]);

run("parallel source tests", [
  "run",
  "--maxWorkers=2",
  ...processIntegrationTests.flatMap((testPath) => ["--exclude", testPath]),
]);
