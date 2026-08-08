import {existsSync, mkdirSync, writeFileSync} from "node:fs";
import {dirname, isAbsolute, relative, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {
  holdDeployment,
  readDatabaseSnapshot,
  runFakePush,
  runMigration,
  runSmoke,
} from "./demo-state.ts";

const defaultDemoRoot = fileURLToPath(new URL("../", import.meta.url));
const demoRoot = process.env.COMMONS_DEMO_ROOT ?? defaultDemoRoot;
const [operation, agent = "unknown-agent", duration = "0"] = process.argv.slice(2);
const seconds = Number(duration);

async function waitForMatrixBarrier(): Promise<void> {
  const configured = process.env.COMMONS_DEMO_BARRIER;
  if (!configured) return;
  const stateRoot = resolve(demoRoot, ".demo_state");
  const barrier = resolve(configured);
  const relativeBarrier = relative(stateRoot, barrier);
  if (relativeBarrier === "" || relativeBarrier.startsWith("..") || isAbsolute(relativeBarrier)) {
    throw new Error("demo barrier must be a file below .demo_state");
  }
  const ready = `${barrier}.ready`;
  const release = `${barrier}.release`;
  mkdirSync(dirname(barrier), {recursive: true, mode: 0o700});
  writeFileSync(ready, `${process.pid}\n`, {encoding: "utf8", mode: 0o600});
  const deadline = Date.now() + 15_000;
  while (!existsSync(release)) {
    if (Date.now() >= deadline) throw new Error("timed out waiting for demo barrier release");
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
}

await waitForMatrixBarrier();

switch (operation) {
  case "deploy":
    await holdDeployment(demoRoot, agent, seconds);
    break;
  case "migrate":
    await runMigration(demoRoot, agent, seconds);
    break;
  case "push":
    await runFakePush(demoRoot, agent, seconds);
    break;
  case "read":
    await readDatabaseSnapshot(demoRoot, agent);
    break;
  case "smoke":
    await runSmoke(demoRoot, agent);
    break;
  default:
    throw new Error(`unknown demo operation: ${String(operation)}`);
}
