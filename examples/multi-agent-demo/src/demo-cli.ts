import {existsSync, mkdirSync, readFileSync, renameSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {spawnSync} from "node:child_process";
import {readDemoLogs, recordUntrustedMessage, resetDemoState} from "./demo-state.ts";

interface Invocation {
  exitCode: number;
  stderr: string;
  stdout: string;
}

interface RoleRecord {
  role: string;
  agentId: string;
  taskId: string;
  runtime: string;
}

const sourceDemoRoot = fileURLToPath(new URL("../", import.meta.url));
const demoRoot = process.env.COMMONS_DEMO_ROOT
  ? resolve(process.env.COMMONS_DEMO_ROOT)
  : sourceDemoRoot;
const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const commonsCli = join(repositoryRoot, "packages", "agent-commons", "dist", "cli", "commons.js");
const operationCommand = join(sourceDemoRoot, "src", "operation-command.ts");
const demoHome = join(demoRoot, ".demo_state", "commons-home");
const roleDirectory = join(demoRoot, ".demo_state", "roles");

function usage(): never {
  throw new Error(`usage: npm run demo -- <command>

commands:
  reset
  register <role> <codex|claude-code|cline> <title>
  plan <role> <summary>
  broadcast <role> <resource> <body>
  deploy|smoke|migrate|read|push <role> [seconds]
  message <sender-role> <recipient-role> <body>
  untrusted <role> <body>
  context <role> <summary>
  complete <role> <summary>
  holder <resource> <mode>
  inbox <role>
  show
  commons <raw Commons arguments...>`);
}

function roleName(value: string | undefined): string {
  if (!value || !/^[a-z0-9][a-z0-9-]{0,47}$/u.test(value)) {
    throw new Error("role must contain lowercase letters, digits, and hyphens");
  }
  return value;
}

function rolePath(role: string): string {
  return join(roleDirectory, `${roleName(role)}.json`);
}

function loadRole(role: string | undefined): RoleRecord {
  const normalized = roleName(role);
  const path = rolePath(normalized);
  if (!existsSync(path)) throw new Error(`role is not registered: ${normalized}`);
  return JSON.parse(readFileSync(path, "utf8")) as RoleRecord;
}

function saveRole(record: RoleRecord): void {
  mkdirSync(roleDirectory, {recursive: true, mode: 0o700});
  const path = rolePath(record.role);
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  renameSync(temporary, path);
}

function withJson(argv: readonly string[]): string[] {
  const separator = argv.indexOf("--");
  return separator === -1
    ? [...argv, "--json"]
    : [...argv.slice(0, separator), "--json", ...argv.slice(separator)];
}

function invokeCommons(argv: readonly string[], json = true): Invocation {
  if (!existsSync(commonsCli)) {
    throw new Error("TypeScript Commons CLI is not built; run npm run build --workspace agent-commons");
  }
  const result = spawnSync(process.execPath, [commonsCli, ...(json ? withJson(argv) : argv)], {
    cwd: demoRoot,
    encoding: "utf8",
    env: {
      ...process.env,
      COMMONS_AGENT_RUNTIME: "codex",
      COMMONS_HOME: demoHome,
      HTTP_PROXY: "not-a-url",
      HTTPS_PROXY: "not-a-url",
      NO_PROXY: "",
    },
    killSignal: "SIGKILL",
    maxBuffer: 2 * 1024 * 1024,
    timeout: 360_000,
  });
  if (result.error) throw result.error;
  return {exitCode: result.status ?? 1, stderr: result.stderr, stdout: result.stdout};
}

function invokeJson<T = Record<string, unknown>>(argv: readonly string[]): T {
  const result = invokeCommons(argv);
  if (result.exitCode !== 0) {
    throw new Error(`Commons failed (${result.exitCode}): ${result.stdout}\n${result.stderr}`);
  }
  if (result.stderr) throw new Error(`Commons wrote unexpected stderr: ${result.stderr}`);
  return JSON.parse(result.stdout) as T;
}

function printInvocation(result: Invocation): void {
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}

function guardedCommand(operation: string, role: RoleRecord, seconds: string | undefined): string[] {
  const duration = seconds ?? (operation === "smoke" || operation === "read" ? "0" : "5");
  const child = [
    "--",
    process.execPath,
    "--experimental-strip-types",
    operationCommand,
    operation,
    role.agentId,
    duration,
  ];
  switch (operation) {
    case "deploy":
    case "smoke":
      return [
        "deploy",
        "staging",
        "--resource",
        "deploy-slot:commons-demo/staging",
        "--agent",
        role.agentId,
        "--ttl",
        "2m",
        "--reason",
        operation === "deploy" ? "Demo staging deploy" : "Smoke needs stable staging",
        ...child,
      ];
    case "migrate":
      return [
        "db",
        "migrate",
        "--resource",
        "db:commons-demo/staging",
        "--agent",
        role.agentId,
        "--ttl",
        "2m",
        "--reason",
        "Demo database migration",
        ...child,
      ];
    case "read":
      return [
        "run",
        "--resource",
        "db:commons-demo/staging",
        "--mode",
        "read",
        "--agent",
        role.agentId,
        "--ttl",
        "1m",
        "--reason",
        "Read migrated database snapshot",
        ...child,
      ];
    case "push":
      return [
        "git",
        "push",
        "--resource",
        "git-branch:commons-demo/main",
        "--agent",
        role.agentId,
        "--ttl",
        "1m",
        "--reason",
        "Demo release push",
        ...child,
      ];
    default:
      throw new Error(`unknown guarded operation: ${operation}`);
  }
}

async function main(argv: string[]): Promise<void> {
  const [command, ...arguments_] = argv;
  if (!command) usage();

  if (command === "reset") {
    resetDemoState(demoRoot);
    invokeJson(["user", "set", "--name", "Demo Operator"]);
    invokeJson([
      "scope",
      "enroll",
      "--workspace",
      demoRoot,
      "--mode",
      "local",
      "--scope",
      "commons-demo",
    ]);
    process.stdout.write("Reset the isolated TypeScript Commons demo state.\n");
    return;
  }

  if (command === "register") {
    const role = roleName(arguments_[0]);
    const runtime = arguments_[1] ?? "codex";
    if (!new Set(["codex", "claude-code", "cline"]).has(runtime)) {
      throw new Error("runtime must be codex, claude-code, or cline");
    }
    const title = arguments_.slice(2).join(" ") || `Commons demo role: ${role}`;
    const task = invokeJson<Record<string, unknown>>(["task", "create", title]);
    const agent = invokeJson<Record<string, unknown>>([
      "agent",
      "register",
      "--runtime",
      runtime,
      "--workspace",
      demoRoot,
      "--name",
      role,
      "--task",
      String(task.task_id),
    ]);
    const record = {
      role,
      runtime,
      agentId: String(agent.agent_id),
      taskId: String(task.task_id),
    };
    saveRole(record);
    process.stdout.write(`${JSON.stringify(record, null, 2)}\n`);
    return;
  }

  if (command === "plan") {
    const role = loadRole(arguments_[0]);
    const summary = arguments_.slice(1).join(" ");
    if (!summary) throw new Error("plan summary is required");
    printInvocation(
      invokeCommons([
        "plan",
        "publish",
        "--task",
        role.taskId,
        "--agent",
        role.agentId,
        "--summary",
        summary,
      ]),
    );
    return;
  }

  if (command === "broadcast") {
    const role = loadRole(arguments_[0]);
    const resource = arguments_[1];
    const body = arguments_.slice(2).join(" ");
    if (!resource || !body) throw new Error("broadcast resource and body are required");
    printInvocation(
      invokeCommons([
        "msg",
        "broadcast",
        body,
        "--sender",
        role.agentId,
        "--task",
        role.taskId,
        "--resource",
        resource,
        "--type",
        "plan",
      ]),
    );
    return;
  }

  if (new Set(["deploy", "smoke", "migrate", "read", "push"]).has(command)) {
    const role = loadRole(arguments_[0]);
    printInvocation(invokeCommons(guardedCommand(command, role, arguments_[1])));
    return;
  }

  if (command === "message") {
    const sender = loadRole(arguments_[0]);
    const recipient = loadRole(arguments_[1]);
    const body = arguments_.slice(2).join(" ");
    if (!body) throw new Error("message body is required");
    printInvocation(
      invokeCommons([
        "msg",
        "send",
        recipient.agentId,
        body,
        "--sender",
        sender.agentId,
        "--task",
        sender.taskId,
      ]),
    );
    return;
  }

  if (command === "untrusted") {
    const role = loadRole(arguments_[0]);
    const body = arguments_.slice(1).join(" ");
    if (!body) throw new Error("untrusted message body is required");
    const message = invokeJson<Record<string, unknown>>([
      "msg",
      "send",
      role.agentId,
      body,
      "--sender",
      role.agentId,
      "--task",
      role.taskId,
      "--type",
      "suspicious",
    ]);
    recordUntrustedMessage(demoRoot, body);
    process.stdout.write(`${JSON.stringify(message, null, 2)}\n`);
    return;
  }

  if (command === "context" || command === "complete") {
    const role = loadRole(arguments_[0]);
    const summary = arguments_.slice(1).join(" ");
    if (!summary) throw new Error("summary is required");
    printInvocation(
      invokeCommons(
        command === "context"
          ? [
              "context",
              "publish",
              "--task",
              role.taskId,
              "--agent",
              role.agentId,
              "--summary",
              summary,
            ]
          : ["task", "complete", role.taskId, "--summary", summary],
      ),
    );
    return;
  }

  if (command === "holder") {
    const resource = arguments_[0];
    const mode = arguments_[1] ?? "write";
    if (!resource) throw new Error("resource is required");
    const payload = invokeJson<{conflicts?: Array<{holder_agent_id?: string}>}>([
      "lease",
      "conflicts",
      resource,
      "--mode",
      mode,
    ]);
    const holder = payload.conflicts?.[0]?.holder_agent_id;
    if (!holder) throw new Error("no active conflicting holder found");
    process.stdout.write(`${holder}\n`);
    return;
  }

  if (command === "inbox") {
    const role = loadRole(arguments_[0]);
    printInvocation(invokeCommons(["inbox", "--agent", role.agentId, "--envelope"]));
    return;
  }

  if (command === "show") {
    const leases = invokeJson<unknown[]>(["lease", "list", "--active"]);
    process.stdout.write(`${JSON.stringify({leases, logs: readDemoLogs(demoRoot)}, null, 2)}\n`);
    return;
  }

  if (command === "commons") {
    printInvocation(invokeCommons(arguments_));
    return;
  }

  usage();
}

await main(process.argv.slice(2));
