import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";

const npmExecPath = process.env.npm_execpath;
const pythonCli = process.env.COMMONS_PYTHON_CLI;
const pythonBin = process.env.COMMONS_PYTHON_BIN;
const pythonSource = process.env.COMMONS_PYTHON_SOURCE;

assert.ok(npmExecPath, "npm_execpath is required");
assert.ok(pythonCli, "COMMONS_PYTHON_CLI must point to the frozen Python oracle");
assert.ok(pythonBin, "COMMONS_PYTHON_BIN must point to the frozen Python interpreter");
assert.ok(pythonSource, "COMMONS_PYTHON_SOURCE must point to the frozen Python source");

function run(label, args, environment, timeoutMs) {
  process.stdout.write(`\n[M7] ${label}\n`);
  const result = spawnSync(process.execPath, [npmExecPath, ...args], {
    env: environment,
    stdio: "inherit",
    timeout: timeoutMs,
  });
  if (result.error) {
    throw new Error(`${label} failed to execute`, {cause: result.error});
  }
  if (result.status !== 0) {
    process.exit(result.status ?? 1);
  }
}

const sourceEnvironment = {...process.env};
delete sourceEnvironment.COMMONS_PYTHON_CLI;
delete sourceEnvironment.COMMONS_PYTHON_BIN;
delete sourceEnvironment.COMMONS_PYTHON_SOURCE;

run("TypeScript source gate", ["run", "check"], sourceEnvironment, 15 * 60_000);
run(
  "Frozen Python CLI manifest",
  ["run", "test:compat:cli-manifest", "--workspace", "agent-commons"],
  process.env,
  2 * 60_000,
);
run(
  "Frozen Python compatibility matrix",
  ["run", "test:compat:python", "--workspace", "agent-commons"],
  process.env,
  12 * 60_000,
);
run(
  "Exact npm package lifecycle",
  ["run", "test:package:install", "--workspace", "agent-commons"],
  process.env,
  8 * 60_000,
);
