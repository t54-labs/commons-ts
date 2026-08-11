import {existsSync, readFileSync, realpathSync} from "node:fs";
import {dirname, extname, isAbsolute, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {parse, type ParserPlugin} from "@babel/parser";
import {
  inspectRuntimeCandidate,
  regularWorkspaceSource,
} from "./architecture-paths.ts";
import {
  defaultRepositoryRoot,
  gitWorktreeFiles,
  relativeRepositoryPath,
  walkWorktree,
} from "./repository.ts";

const sourceExtensions = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const runtimeExtensionCandidates: Readonly<Record<string, readonly string[]>> = {
  ".cjs": [".cts", ".cjs"],
  ".js": [".ts", ".tsx", ".js", ".jsx"],
  ".jsx": [".tsx", ".jsx"],
  ".mjs": [".mts", ".mjs"],
};
const workspaceSourcePattern = /^(?:apps|examples|packages|tools)\/[^/]+\/src\//u;

export interface ArchitectureFinding {
  detail: string;
  line: number;
  path: string;
  rule:
    | "forbidden-runtime-import"
    | "outside-repository-import"
    | "runtime-cycle"
    | "source-not-regular"
    | "source-parse-error"
    | "unresolved-runtime-import";
}

interface RuntimeEdge {
  line: number;
  source: string;
  target: string;
}

interface WorkspacePackage {
  directory: string;
  name: string;
  sourceEntry: string | null;
}

interface RuntimeTargetResolution {
  outsideRepository: boolean;
  target: string | null;
}

function codepointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function isSourceFile(path: string): boolean {
  return sourceExtensions.has(extname(path));
}

function isWorkspaceSource(path: string): boolean {
  return workspaceSourcePattern.test(path) && isSourceFile(path);
}

type SyntaxNode = Record<string, unknown> & {type: string};

function syntaxNode(value: unknown): SyntaxNode | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
      typeof (value as Record<string, unknown>)["type"] === "string"
    ? (value as SyntaxNode)
    : null;
}

function literalModuleSpecifier(value: unknown): string | null {
  const node = syntaxNode(value);
  return node && (node.type === "StringLiteral" || node.type === "Literal") &&
      typeof node["value"] === "string"
    ? node["value"]
    : null;
}

function nodeLine(node: SyntaxNode): number {
  const location = node["loc"];
  if (typeof location !== "object" || location === null || Array.isArray(location)) return 1;
  const start = (location as Record<string, unknown>)["start"];
  if (typeof start !== "object" || start === null || Array.isArray(start)) return 1;
  const line = (start as Record<string, unknown>)["line"];
  return typeof line === "number" ? line : 1;
}

function importIsRuntime(node: SyntaxNode): boolean {
  if (node["importKind"] === "type" || node["importKind"] === "typeof") return false;
  const specifiers = node["specifiers"];
  if (!Array.isArray(specifiers) || specifiers.length === 0) return true;
  return specifiers.some((value) => {
    const specifier = syntaxNode(value);
    return !specifier || (specifier["importKind"] !== "type" && specifier["importKind"] !== "typeof");
  });
}

function exportIsRuntime(node: SyntaxNode): boolean {
  if (node["exportKind"] === "type") return false;
  if (node.type === "ExportAllDeclaration") return true;
  const specifiers = node["specifiers"];
  if (!Array.isArray(specifiers) || specifiers.length === 0) return true;
  return specifiers.some((value) => syntaxNode(value)?.["exportKind"] !== "type");
}

function callExpressionSpecifier(node: SyntaxNode): unknown | null {
  const callee = syntaxNode(node["callee"]);
  const argumentsValue = node["arguments"];
  if (!Array.isArray(argumentsValue)) return null;
  if (callee?.type === "Import" && argumentsValue.length >= 1) return argumentsValue[0];
  if (
    callee?.type === "Identifier" &&
    callee["name"] === "require" &&
    argumentsValue.length === 1
  ) {
    return argumentsValue[0];
  }
  return null;
}

function runtimeSpecifierNode(node: SyntaxNode): unknown | null {
  if (node.type === "ImportDeclaration") {
    return importIsRuntime(node) ? node["source"] : null;
  }
  if (node.type === "ExportNamedDeclaration" || node.type === "ExportAllDeclaration") {
    return node["source"] && exportIsRuntime(node) ? node["source"] : null;
  }
  if (node.type === "TSImportEqualsDeclaration" && node["importKind"] !== "type") {
    const moduleReference = syntaxNode(node["moduleReference"]);
    return moduleReference?.type === "TSExternalModuleReference"
      ? moduleReference["expression"]
      : null;
  }
  if (node.type === "ImportExpression") return node["source"];
  if (node.type === "CallExpression") return callExpressionSpecifier(node);
  return null;
}

function parserPlugins(path: string): ParserPlugin[] {
  const extension = extname(path);
  const plugins: ParserPlugin[] = ["decorators-legacy"];
  if ([".cts", ".mts", ".ts", ".tsx"].includes(extension)) plugins.push("typescript");
  if ([".jsx", ".tsx"].includes(extension)) plugins.push("jsx");
  return plugins;
}

function runtimeSpecifiers(sourceText: string, path: string): Array<{line: number; specifier: string}> {
  const extension = extname(path);
  const ast = parse(sourceText, {
    plugins: parserPlugins(path),
    sourceFilename: path,
    sourceType: extension === ".cjs" ? "commonjs" : "unambiguous",
  });
  const result: Array<{line: number; specifier: string}> = [];
  const seen = new Set<object>();
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const node = syntaxNode(value);
    if (!node || seen.has(node)) return;
    seen.add(node);
    const specifier = literalModuleSpecifier(runtimeSpecifierNode(node));
    if (specifier) result.push({line: nodeLine(node), specifier});
    for (const child of Object.values(node)) visit(child);
  };
  visit(ast);
  return result;
}

function sourceEntry(directory: string, packageJson: Record<string, unknown>): string | null {
  const exportsValue = packageJson["exports"];
  if (typeof exportsValue === "object" && exportsValue !== null && !Array.isArray(exportsValue)) {
    const rootExport = (exportsValue as Record<string, unknown>)["."];
    if (typeof rootExport === "object" && rootExport !== null && !Array.isArray(rootExport)) {
      const typesPath = (rootExport as Record<string, unknown>)["types"];
      if (typeof typesPath === "string" && typesPath.startsWith("./dist/")) {
        return resolve(directory, typesPath.replace(/^\.\/dist\//u, "src/").replace(/\.d\.ts$/u, ".ts"));
      }
    }
  }
  for (const candidate of [resolve(directory, "src", "index.ts"), resolve(directory, "src", "index.tsx")]) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function workspacePackages(root: string): WorkspacePackage[] {
  const packages: WorkspacePackage[] = [];
  for (const relativePath of walkWorktree(root, (path) => path.endsWith(`${sep}package.json`))) {
    const path = relativeRepositoryPath(root, relativePath);
    if (!/^(?:apps|examples|packages|tools)\/[^/]+\/package\.json$/u.test(path)) continue;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(relativePath, "utf8"));
    } catch {
      continue;
    }
    if (typeof value !== "object" || value === null || Array.isArray(value)) continue;
    const name = (value as Record<string, unknown>)["name"];
    if (typeof name !== "string") continue;
    const directory = dirname(relativePath);
    packages.push({directory, name, sourceEntry: sourceEntry(directory, value as Record<string, unknown>)});
  }
  return packages.sort((left, right) => codepointCompare(left.name, right.name));
}

function candidatePaths(base: string): string[] {
  const extension = extname(base);
  const candidates: string[] = [];
  if (extension) {
    const replacements = runtimeExtensionCandidates[extension] ?? [extension];
    const stem = base.slice(0, -extension.length);
    for (const replacement of replacements) candidates.push(`${stem}${replacement}`);
  } else {
    candidates.push(base);
    for (const candidateExtension of sourceExtensions) candidates.push(`${base}${candidateExtension}`);
    for (const candidateExtension of sourceExtensions) {
      candidates.push(resolve(base, `index${candidateExtension}`));
    }
  }
  return candidates;
}

function resolveRuntimeTarget(
  root: string,
  importer: string,
  specifier: string,
  packagesByName: ReadonlyMap<string, WorkspacePackage>,
): RuntimeTargetResolution {
  let base: string;
  if (specifier.startsWith(".")) {
    base = resolve(dirname(importer), specifier);
  } else {
    const workspacePackage = [...packagesByName.values()].find(
      (candidate) => specifier === candidate.name || specifier.startsWith(`${candidate.name}/`),
    );
    if (!workspacePackage) return {outsideRepository: false, target: null};
    const subpath = specifier === workspacePackage.name
      ? null
      : specifier.slice(workspacePackage.name.length + 1);
    if (subpath) base = resolve(workspacePackage.directory, "src", subpath);
    else if (workspacePackage.sourceEntry) base = workspacePackage.sourceEntry;
    else return {outsideRepository: false, target: null};
  }
  let outsideRepository = false;
  for (const candidate of candidatePaths(base)) {
    const resolution = inspectRuntimeCandidate(root, candidate);
    if (resolution.kind === "resolved") {
      return {outsideRepository: false, target: resolution.target};
    }
    if (resolution.kind === "outside-repository") outsideRepository = true;
  }
  return {outsideRepository, target: null};
}

function internalSpecifierPath(
  specifier: string,
  packagesByName: ReadonlyMap<string, WorkspacePackage>,
): string {
  const query = specifier.indexOf("?");
  const fragment = specifier.indexOf("#");
  const boundaries = [query, fragment].filter((index) => index >= 0);
  const path = boundaries.length === 0 ? specifier : specifier.slice(0, Math.min(...boundaries));
  const isInternal =
    path.startsWith(".") ||
    [...packagesByName.keys()].some(
      (packageName) => path === packageName || path.startsWith(`${packageName}/`),
    );
  return isInternal ? path : specifier;
}

function unresolvedInternalSpecifier(
  specifier: string,
  packagesByName: ReadonlyMap<string, WorkspacePackage>,
): boolean {
  if (specifier.startsWith(".")) {
    const extension = extname(specifier);
    return extension === "" || sourceExtensions.has(extension) || extension in runtimeExtensionCandidates;
  }
  return [...packagesByName.keys()].some(
    (packageName) => specifier === packageName || specifier.startsWith(`${packageName}/`),
  );
}

function owner(path: string): {kind: string; workspace: string} | null {
  const [kind, workspace] = path.split("/");
  return kind && workspace && ["apps", "examples", "packages", "tools"].includes(kind)
    ? {kind, workspace}
    : null;
}

function packageTestingSource(path: string): boolean {
  const pathOwner = owner(path);
  return pathOwner?.kind === "packages" &&
    path.startsWith(`packages/${pathOwner.workspace}/src/testing/`);
}

function packageProductionSource(path: string): boolean {
  const pathOwner = owner(path);
  return pathOwner?.kind === "packages" && !packageTestingSource(path);
}

function forbiddenBoundary(source: string, target: string): string | null {
  const sourceOwner = owner(source);
  const targetOwner = owner(target);
  if (packageProductionSource(source) && packageTestingSource(target)) {
    return "package production source must not depend on package testing infrastructure";
  }
  if (
    packageProductionSource(source) &&
    (targetOwner?.kind === "apps" || targetOwner?.kind === "examples")
  ) {
    return "package production source must not depend on application or example source";
  }
  if (
    (sourceOwner?.kind === "apps" || sourceOwner?.kind === "examples") &&
    ((targetOwner?.kind === "tools" && targetOwner.workspace === "repository") ||
      target === "deploy" ||
      target.startsWith("deploy/"))
  ) {
    return "application and example source must not depend on repository or deployment internals";
  }
  return null;
}

function cycleChain(component: readonly string[], edges: ReadonlyMap<string, readonly RuntimeEdge[]>): RuntimeEdge[] {
  const members = new Set(component);
  const start = [...component].sort(codepointCompare)[0];
  if (!start) return [];
  const path: RuntimeEdge[] = [];
  const visiting = new Set<string>([start]);
  const search = (source: string): boolean => {
    for (const edge of edges.get(source) ?? []) {
      if (!members.has(edge.target)) continue;
      path.push(edge);
      if (edge.target === start) return true;
      if (!visiting.has(edge.target)) {
        visiting.add(edge.target);
        if (search(edge.target)) return true;
        visiting.delete(edge.target);
      }
      path.pop();
    }
    return false;
  };
  return search(start) ? path : [];
}

function stronglyConnectedComponents(
  nodes: readonly string[],
  edges: ReadonlyMap<string, readonly RuntimeEdge[]>,
): string[][] {
  let nextIndex = 0;
  const indexes = new Map<string, number>();
  const lowLinks = new Map<string, number>();
  const stack: string[] = [];
  const onStack = new Set<string>();
  const result: string[][] = [];
  const visit = (node: string): void => {
    indexes.set(node, nextIndex);
    lowLinks.set(node, nextIndex);
    nextIndex += 1;
    stack.push(node);
    onStack.add(node);
    for (const edge of edges.get(node) ?? []) {
      if (!indexes.has(edge.target)) {
        visit(edge.target);
        lowLinks.set(node, Math.min(lowLinks.get(node)!, lowLinks.get(edge.target)!));
      } else if (onStack.has(edge.target)) {
        lowLinks.set(node, Math.min(lowLinks.get(node)!, indexes.get(edge.target)!));
      }
    }
    if (lowLinks.get(node) !== indexes.get(node)) return;
    const component: string[] = [];
    let member: string;
    do {
      member = stack.pop()!;
      onStack.delete(member);
      component.push(member);
    } while (member !== node);
    result.push(component.sort(codepointCompare));
  };
  for (const node of nodes) if (!indexes.has(node)) visit(node);
  return result;
}

export function checkArchitecture(root: string): ArchitectureFinding[] {
  const normalizedRoot = realpathSync(resolve(root));
  const absoluteSources: string[] = [];
  const findings: ArchitectureFinding[] = [];
  for (const path of gitWorktreeFiles(normalizedRoot).filter(isWorkspaceSource)) {
    try {
      absoluteSources.push(regularWorkspaceSource(normalizedRoot, path));
    } catch (error) {
      findings.push({
        detail: error instanceof Error ? error.message : String(error),
        line: 1,
        path,
        rule: "source-not-regular",
      });
    }
  }
  const sources = absoluteSources.map((path) => relativeRepositoryPath(normalizedRoot, path));
  const sourceSet = new Set(absoluteSources.map((path) => resolve(path)));
  const packagesByName = new Map(workspacePackages(normalizedRoot).map((entry) => [entry.name, entry]));
  const edges = new Map<string, RuntimeEdge[]>();
  for (const absoluteSource of absoluteSources) {
    const source = relativeRepositoryPath(normalizedRoot, absoluteSource);
    let imports: Array<{line: number; specifier: string}>;
    try {
      imports = runtimeSpecifiers(readFileSync(absoluteSource, "utf8"), absoluteSource);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const lineMatch = message.match(/\((\d+):\d+\)/u);
      findings.push({
        detail: message.replace(`${absoluteSource}: `, ""),
        line: lineMatch ? Number(lineMatch[1]) : 1,
        path: source,
        rule: "source-parse-error",
      });
      edges.set(source, []);
      continue;
    }
    const runtimeEdges: RuntimeEdge[] = [];
    for (const imported of imports) {
      const specifierPath = internalSpecifierPath(imported.specifier, packagesByName);
      const resolution = resolveRuntimeTarget(
        normalizedRoot,
        absoluteSource,
        specifierPath,
        packagesByName,
      );
      if (!resolution.target) {
        if (resolution.outsideRepository && imported.specifier.startsWith(".")) {
          findings.push({
            detail: `relative runtime import resolves outside repository: ${imported.specifier}`,
            line: imported.line,
            path: source,
            rule: "outside-repository-import",
          });
        } else if (unresolvedInternalSpecifier(specifierPath, packagesByName)) {
          findings.push({
            detail: `runtime module cannot be resolved: ${imported.specifier}`,
            line: imported.line,
            path: source,
            rule: "unresolved-runtime-import",
          });
        }
        continue;
      }
      const absoluteTarget = resolution.target;
      const rootRelation = relative(normalizedRoot, absoluteTarget);
      if (
        imported.specifier.startsWith(".") &&
        (rootRelation === ".." || rootRelation.startsWith(`..${sep}`) || isAbsolute(rootRelation))
      ) {
        findings.push({
          detail: `relative runtime import resolves outside repository: ${imported.specifier}`,
          line: imported.line,
          path: source,
          rule: "outside-repository-import",
        });
        continue;
      }
      const target = relativeRepositoryPath(normalizedRoot, absoluteTarget);
      const boundary = forbiddenBoundary(source, target);
      if (boundary) {
        findings.push({
          detail: `${boundary}: ${source} -> ${target}`,
          line: imported.line,
          path: source,
          rule: "forbidden-runtime-import",
        });
      }
      if (sourceSet.has(absoluteTarget)) runtimeEdges.push({line: imported.line, source, target});
    }
    edges.set(
      source,
      runtimeEdges.sort((left, right) =>
        codepointCompare(`${left.target}\0${String(left.line)}`, `${right.target}\0${String(right.line)}`),
      ),
    );
  }
  for (const component of stronglyConnectedComponents(sources, edges)) {
    const selfCycle = component.length === 1 && (edges.get(component[0]!) ?? []).some((edge) => edge.target === component[0]);
    if (component.length < 2 && !selfCycle) continue;
    const chain = cycleChain(component, edges);
    if (chain.length === 0) continue;
    findings.push({
      detail: chain.map((edge) => `${edge.source}:${String(edge.line)}`).concat(chain[0]!.source).join(" -> "),
      line: chain[0]!.line,
      path: chain[0]!.source,
      rule: "runtime-cycle",
    });
  }
  return findings.sort((left, right) =>
    codepointCompare(
      `${left.path}\0${String(left.line).padStart(10, "0")}\0${left.rule}\0${left.detail}`,
      `${right.path}\0${String(right.line).padStart(10, "0")}\0${right.rule}\0${right.detail}`,
    ),
  );
}

function main(): void {
  const {values} = parseArgs({
    options: {json: {type: "boolean", default: false}, root: {type: "string"}},
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const findings = checkArchitecture(root);
  if (values.json) {
    process.stdout.write(`${JSON.stringify({findings}, null, 2)}\n`);
  } else if (findings.length === 0) {
    process.stdout.write("Architecture dependency checks passed.\n");
  } else {
    for (const finding of findings) {
      process.stderr.write(
        `ERROR: ${finding.path}:${String(finding.line)}: ${finding.rule}: ${finding.detail}\n`,
      );
    }
  }
  if (findings.length > 0) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
