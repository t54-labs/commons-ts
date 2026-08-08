import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {basename, dirname, join, resolve} from "node:path";
import {runOnce} from "./worker.ts";

export const demoLogNames = ["deploy", "migration", "smoke", "read", "git", "messages"] as const;

export interface DemoStatePaths {
  root: string;
  state: string;
  version: string;
}

export function demoStatePaths(demoRoot: string): DemoStatePaths {
  const state = join(demoRoot, ".demo_state");
  return {root: demoRoot, state, version: join(state, "db_version.txt")};
}

function timestamp(): string {
  return new Date().toISOString().replace(/\.\d{3}Z$/u, "Z");
}

function boundedSeconds(seconds: number): number {
  if (!Number.isInteger(seconds) || seconds < 0 || seconds > 300) {
    throw new RangeError("demo duration must be an integer from 0 through 300 seconds");
  }
  return seconds;
}

function appendEvent(
  paths: DemoStatePaths,
  logName: (typeof demoLogNames)[number],
  event: string,
  fields: Record<string, string | number>,
): void {
  mkdirSync(paths.state, {recursive: true, mode: 0o700});
  const suffix = Object.entries(fields)
    .map(([key, value]) => `${key}=${String(value)}`)
    .join(" ");
  appendFileSync(join(paths.state, `${logName}.log`), `${timestamp()} ${event} ${suffix}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
}

async function timedOperation(
  paths: DemoStatePaths,
  logName: (typeof demoLogNames)[number],
  label: string,
  agent: string,
  seconds: number,
  fields: Record<string, string>,
): Promise<void> {
  const duration = boundedSeconds(seconds);
  appendEvent(paths, logName, `${label}-start`, {agent, ...fields});
  for (let second = 1; second <= duration; second += 1) {
    appendEvent(paths, logName, `${label}-tick`, {agent, second: `${second}/${duration}`});
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
  appendEvent(paths, logName, `${label}-finish`, {agent, ...fields});
}

export function initializeDemoState(demoRoot: string): DemoStatePaths {
  const paths = demoStatePaths(demoRoot);
  mkdirSync(paths.state, {recursive: true, mode: 0o700});
  for (const logName of demoLogNames) {
    writeFileSync(join(paths.state, `${logName}.log`), "", {encoding: "utf8", mode: 0o600});
  }
  writeFileSync(paths.version, "not-yet-migrated\n", {encoding: "utf8", mode: 0o600});
  return paths;
}

export function resetDemoState(demoRoot: string): DemoStatePaths {
  const resolvedRoot = resolve(demoRoot);
  const paths = demoStatePaths(resolvedRoot);
  if (dirname(paths.state) !== resolvedRoot || basename(paths.state) !== ".demo_state") {
    throw new Error("refusing to reset state outside the demo workspace");
  }
  rmSync(paths.state, {force: true, recursive: true});
  return initializeDemoState(resolvedRoot);
}

export async function holdDeployment(
  demoRoot: string,
  agent: string,
  seconds: number,
): Promise<void> {
  await timedOperation(
    demoStatePaths(demoRoot),
    "deploy",
    "deploy",
    agent,
    seconds,
    {environment: "commons-demo/staging"},
  );
}

export async function runSmoke(demoRoot: string, agent: string): Promise<void> {
  const paths = demoStatePaths(demoRoot);
  appendEvent(paths, "smoke", "smoke-start", {agent, environment: "commons-demo/staging"});
  appendEvent(paths, "smoke", "smoke-check", {agent, worker: runOnce()});
  appendEvent(paths, "smoke", "smoke-finish", {agent, status: "ok"});
}

export async function runMigration(
  demoRoot: string,
  agent: string,
  seconds: number,
): Promise<void> {
  const paths = demoStatePaths(demoRoot);
  await timedOperation(paths, "migration", "migration", agent, seconds, {
    file: "migrations/001_add_audit_log.sql",
  });
  writeFileSync(
    paths.version,
    `001_add_audit_log.sql applied_by=${agent} applied_at=${timestamp()}\n`,
    {encoding: "utf8", mode: 0o600},
  );
}

export async function readDatabaseSnapshot(demoRoot: string, agent: string): Promise<void> {
  const paths = demoStatePaths(demoRoot);
  const version = existsSync(paths.version)
    ? readFileSync(paths.version, "utf8").trim().replaceAll(/\s+/gu, " ")
    : "not-yet-migrated";
  appendEvent(paths, "read", "read-start", {agent, resource: "db:commons-demo/staging"});
  appendEvent(paths, "read", "read-version", {agent, version});
  appendEvent(paths, "read", "read-finish", {agent});
}

export async function runFakePush(
  demoRoot: string,
  agent: string,
  seconds: number,
): Promise<void> {
  await timedOperation(demoStatePaths(demoRoot), "git", "push", agent, seconds, {
    branch: "commons-demo/main",
  });
}

export function recordUntrustedMessage(demoRoot: string, body: string): void {
  const paths = demoStatePaths(demoRoot);
  appendEvent(paths, "messages", "untrusted-message", {body: JSON.stringify(body)});
}

export function readDemoLogs(demoRoot: string): Record<string, string> {
  const paths = demoStatePaths(demoRoot);
  return Object.fromEntries(
    demoLogNames.map((name) => {
      const path = join(paths.state, `${name}.log`);
      return [name, existsSync(path) ? readFileSync(path, "utf8") : ""];
    }),
  );
}
