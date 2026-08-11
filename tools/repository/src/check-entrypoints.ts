import {
  closeSync,
  constants,
  existsSync,
  lstatSync,
  openSync,
  readFileSync,
  readSync,
} from "node:fs";
import {basename, extname, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {
  defaultRepositoryRoot,
  gitWorktreeFiles,
  repositoryPath,
} from "./repository.ts";

export interface EntrypointFinding {
  path: string;
  rule:
    | "command-document-drift"
    | "command-document-missing"
    | "direct-legacy-runtime"
    | "legacy-build-file"
    | "package-json-invalid"
    | "python-shebang"
    | "python-source"
    | "root-script-drift"
    | "root-script-missing";
}

export const canonicalRootScripts = {
  build: "npm run build --workspaces --if-present",
  "build:console": "npm run build --workspace @agent-commons/console",
  check: "npm run typecheck && npm run check:architecture && npm run check:maintainability && npm run test",
  "check:architecture": "npm run check:architecture --workspace @agent-commons/repository-tools",
  "check:maintainability": "npm run check:maintainability --workspace @agent-commons/repository-tools",
  "check:docs": "npm run check:docs --workspace @agent-commons/repository-tools",
  "check:entrypoints": "npm run check:entrypoints --workspace @agent-commons/repository-tools",
  "check:parity": "npm run check:parity --workspace @agent-commons/repository-tools",
  "check:public": "npm run check:public --workspace @agent-commons/repository-tools && npm run check:history --workspace @agent-commons/repository-tools",
  "check:release": "npm run check:release:candidate --workspace @agent-commons/repository-tools",
  "check:release:source": "npm run check:release --workspace @agent-commons/repository-tools",
  "check:video": "npm run check --workspace @agent-commons/video",
  demo: "npm run build --workspace agent-commons && npm run demo --workspace @agent-commons/multi-agent-demo --",
  "render:poster": "npm run render:poster --workspace @agent-commons/video",
  test: "npm run test --workspaces --if-present",
  "test:all": "npm run test:compatibility && npm run test:gate:m8 && npm run test:gate:m9:assets && npm run test:gate:m9:video && npm run test:gate:m9:console && npm run test:gate:m9:repository && npm run check:parity && npm run test:gate:m10:fuzz && npm run test:gate:m10:leases && npm run test:gate:m10:durability && npm run test:gate:m10:migrations && npm run test:gate:m10:security && npm run test:gate:m10:performance && npm run test:gate:m10:soak",
  "test:compatibility": "npm run check:compatibility-report && npm run test:gate:m7 && npm run test:gate:m9:demo",
  "test:console": "npm run test:gate:m9:console",
  "test:core": "npm test --workspace agent-commons",
  "test:gate:m10:durability": "npm run test:durability --workspace agent-commons",
  "test:gate:m10:fuzz": "npm run test:fuzz --workspace agent-commons",
  "test:gate:m10:leases": "npm run test:lease:stress --workspace agent-commons",
  "test:gate:m10:migrations": "npm run test:migration:faults --workspace agent-commons",
  "test:gate:m10:parity": "npm run check:parity && npm run test:core",
  "test:gate:m10:performance": "npm run test:performance --workspace agent-commons",
  "test:gate:m10:security": "npm run test:security --workspace agent-commons",
  "test:gate:m10:soak": "npm run test:soak --workspace agent-commons",
  "test:repository": "npm run test:gate:m9:repository",
  typecheck: "npm run typecheck --workspaces --if-present",
} as const;

export const legacyCommandMigrations = [
  {legacy: "make install", replacement: "npm ci"},
  {legacy: "make test", replacement: "npm run test:core"},
  {legacy: "make test-python", replacement: "npm run test:core"},
  {legacy: "make docs-check", replacement: "npm run check:docs"},
  {legacy: "make public-check", replacement: "npm run check:public"},
  {legacy: "make release-source-check", replacement: "npm run check:release:source"},
  {legacy: "make web-install", replacement: "npm ci"},
  {legacy: "make web-build", replacement: "npm run build:console"},
  {legacy: "make web-e2e", replacement: "npm run test:console"},
  {legacy: "make video-install", replacement: "npm ci"},
  {legacy: "make video-check", replacement: "npm run check:video"},
  {legacy: "make marketing-assets", replacement: "npm run render:poster"},
  {legacy: "make check", replacement: "npm run check"},
  {legacy: "make test-all", replacement: "npm run test:all"},
  {legacy: "make demo", replacement: "npm run demo -- <command>"},
] as const;

const commandDocument = "docs/development/commands.md";
const legacyBuildNames = new Set(["gnumakefile", "makefile"]);
const directLegacyRuntime =
  /(?:^|&&|\|\||;|\|)\s*(?:(?:env|sudo)\s+)*(?:[A-Za-z_][A-Za-z0-9_]*=[^\s]+\s+)*(?:g?make|pip(?:3(?:\.\d+)?)?|python(?:3(?:\.\d+)?)?)(?:\.exe)?\b/u;
const legacyExecutableName = /^(?:g?make|pip(?:3(?:\.\d+)?)?|python(?:3(?:\.\d+)?)?)(?:\.exe)?$/u;

function packageScripts(path: string): Record<string, string> | null {
  const value = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const scripts = (value as Record<string, unknown>)["scripts"];
  if (scripts === undefined) return {};
  if (typeof scripts !== "object" || scripts === null || Array.isArray(scripts)) return null;
  const result: Record<string, string> = {};
  for (const [name, command] of Object.entries(scripts)) {
    if (typeof command !== "string") return null;
    result[name] = command;
  }
  return result;
}

function filePrefix(path: string): string {
  const status = lstatSync(path);
  if (!status.isFile()) return "";
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  const buffer = Buffer.allocUnsafe(256);
  try {
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return buffer.subarray(0, length).toString("utf8");
  } finally {
    closeSync(descriptor);
  }
}

function shellSurface(path: string): boolean {
  const name = basename(path).toLowerCase();
  const extension = extname(path).toLowerCase();
  return (
    name.startsWith("dockerfile") ||
    extension === ".sh" ||
    (path.startsWith(".github/workflows/") && [".yaml", ".yml"].includes(extension))
  );
}

function directShellLegacyRuntime(line: string): boolean {
  let remainder = line.trim();
  if (!remainder || remainder.startsWith("#")) return false;
  remainder = remainder.replace(/^-\s+/u, "");
  remainder = remainder.replace(/^run:\s*/iu, "");
  remainder = remainder.replace(/^RUN\s+/u, "");
  return remainder.split(/&&|\|\||[;|]/u).some((segment) => {
    let commandLine = segment.trim();
    for (;;) {
      const assignment = commandLine.match(
        /^[A-Za-z_][A-Za-z0-9_]*=(?:"[^"]*"|'[^']*'|\S+)\s+/u,
      );
      if (assignment) {
        commandLine = commandLine.slice(assignment[0].length);
        continue;
      }
      const wrapper = commandLine.match(/^(?:env|sudo)\s+/u);
      if (!wrapper) break;
      commandLine = commandLine.slice(wrapper[0].length);
    }
    const token = commandLine.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))/u);
    const command = token?.[1] ?? token?.[2] ?? token?.[3];
    return command ? legacyExecutableName.test(basename(command)) : false;
  });
}

export function scanEntrypoints(root: string): EntrypointFinding[] {
  const normalizedRoot = resolve(root);
  const findings: EntrypointFinding[] = [];
  const files = gitWorktreeFiles(normalizedRoot);
  for (const path of files) {
    const lowerName = basename(path).toLowerCase();
    if (legacyBuildNames.has(lowerName)) findings.push({path, rule: "legacy-build-file"});
    if ([".py", ".pyi"].includes(extname(path).toLowerCase())) {
      findings.push({path, rule: "python-source"});
    }
    const absolute = repositoryPath(normalizedRoot, path);
    try {
      if (/^#![^\n]*(?:^|[\s/])python(?:3(?:\.\d+)?)?(?:\s|$)/u.test(filePrefix(absolute))) {
        findings.push({path, rule: "python-shebang"});
      }
    } catch {
      continue;
    }
    if (shellSurface(path)) {
      for (const [index, line] of readFileSync(absolute, "utf8").split("\n").entries()) {
        if (directShellLegacyRuntime(line)) {
          findings.push({path: `${path}#L${String(index + 1)}`, rule: "direct-legacy-runtime"});
        }
      }
    }
    if (lowerName !== "package.json") continue;
    let scripts: Record<string, string> | null;
    try {
      scripts = packageScripts(absolute);
    } catch {
      scripts = null;
    }
    if (!scripts) {
      findings.push({path, rule: "package-json-invalid"});
      continue;
    }
    for (const [name, command] of Object.entries(scripts)) {
      if (directLegacyRuntime.test(command)) {
        findings.push({path: `${path}#scripts.${name}`, rule: "direct-legacy-runtime"});
      }
    }
  }

  const rootPackage = repositoryPath(normalizedRoot, "package.json");
  let rootScripts: Record<string, string> | null;
  try {
    rootScripts = packageScripts(rootPackage);
  } catch {
    rootScripts = null;
  }
  if (!rootScripts) {
    findings.push({path: "package.json", rule: "package-json-invalid"});
  } else {
    for (const [name, expected] of Object.entries(canonicalRootScripts)) {
      const actual = rootScripts[name];
      if (actual === undefined) findings.push({path: `package.json#scripts.${name}`, rule: "root-script-missing"});
      else if (actual !== expected) findings.push({path: `package.json#scripts.${name}`, rule: "root-script-drift"});
    }
  }

  const documentPath = repositoryPath(normalizedRoot, commandDocument);
  if (!existsSync(documentPath)) {
    findings.push({path: commandDocument, rule: "command-document-missing"});
  } else {
    const lines = readFileSync(documentPath, "utf8").split("\n");
    for (const migration of legacyCommandMigrations) {
      if (!lines.some((line) => line.includes(`\`${migration.legacy}\``) && line.includes(`\`${migration.replacement}\``))) {
        findings.push({path: `${commandDocument}#${migration.legacy}`, rule: "command-document-drift"});
      }
    }
  }
  return findings.sort((left, right) =>
    `${left.path}\0${left.rule}`.localeCompare(`${right.path}\0${right.rule}`),
  );
}

function main(): void {
  const {values} = parseArgs({
    options: {json: {type: "boolean", default: false}, root: {type: "string"}},
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const findings = scanEntrypoints(root);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({findings}, null, 2)}\n`);
  } else if (findings.length === 0) {
    process.stdout.write("Repository entrypoint checks passed.\n");
  } else {
    for (const finding of findings) {
      process.stderr.write(`ERROR: ${JSON.stringify(finding.path)}: ${finding.rule}\n`);
    }
  }
  if (findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
