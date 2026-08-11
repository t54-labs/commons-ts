import {lstatSync, readFileSync, realpathSync} from "node:fs";
import {extname, isAbsolute, join, relative, sep} from "node:path";
import {parse, type ParserPlugin} from "@babel/parser";
import {gitWorktreeFiles} from "./repository.ts";

export const productionFileLineLimit = 600;
export const testFileLineLimit = 800;
export const productionFunctionLineLimit = 200;
export const testFunctionLineLimit = 400;
export const productionFunctionComplexityLimit = 25;
export const testFunctionComplexityLimit = 25;
const measuredExtensions = new Set([
  ".cjs",
  ".css",
  ".cts",
  ".js",
  ".jsx",
  ".mjs",
  ".mts",
  ".sh",
  ".ts",
  ".tsx",
]);
const parsedExtensions = new Set([".cjs", ".cts", ".js", ".jsx", ".mjs", ".mts", ".ts", ".tsx"]);
const generatedPathPattern = /(?:^|\/)(?:coverage|dist|node_modules|playwright-report|test-results)(?:\/|$)/u;
const testPathPattern = /(?:^|\/)(?:e2e|test|tests)(?:\/|$)|\.(?:spec|test)\.[^.]+$/u;

interface SyntaxNode {
  type: string;
  end?: number | null;
  loc?: {
    start: {line: number};
    end: {line: number};
  } | null;
  start?: number | null;
  [key: string]: unknown;
}

export interface FunctionMetric {
  complexity: number;
  id: string;
  line: number;
  lines: number;
}

export interface SourceMetrics {
  complexity: number;
  functionLines: number;
  functions: FunctionMetric[];
  lines: number;
  path: string;
  test: boolean;
}

export interface FunctionAllowance {
  complexity?: number;
  function_lines?: number;
}

export interface MetricAllowance {
  functions?: Record<string, FunctionAllowance>;
  lines?: number;
}

export interface MaintainabilityBaseline {
  schema_version: 1;
  thresholds: {
    production_file_lines: number;
    production_function_complexity: number;
    production_function_lines: number;
    test_file_lines: number;
    test_function_complexity: number;
    test_function_lines: number;
  };
  exceptions: Record<string, MetricAllowance>;
}

export interface MaintainabilityFinding {
  actual?: number;
  allowed?: number;
  detail: string;
  function?: string;
  line?: number;
  path: string;
  rule:
    | "baseline-drift"
    | "baseline-invalid"
    | "function-complexity"
    | "function-lines"
    | "source-not-regular"
    | "source-parse-error"
    | "source-read-error"
    | "source-too-large"
    | "stale-baseline";
}

function codepointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function syntaxNode(value: unknown): SyntaxNode | null {
  return typeof value === "object" && value !== null && !Array.isArray(value)
      && typeof (value as Record<string, unknown>)["type"] === "string"
    ? value as SyntaxNode
    : null;
}

function isFunction(node: SyntaxNode): boolean {
  return [
    "ArrowFunctionExpression",
    "ClassMethod",
    "ClassPrivateMethod",
    "FunctionDeclaration",
    "FunctionExpression",
    "ObjectMethod",
  ].includes(node.type);
}

function branchIncrement(node: SyntaxNode): number {
  if ([
    "AssignmentPattern",
    "CatchClause",
    "ConditionalExpression",
    "DoWhileStatement",
    "ForInStatement",
    "ForOfStatement",
    "ForStatement",
    "IfStatement",
    "WhileStatement",
  ].includes(node.type)) return 1;
  if (node.type === "SwitchCase") return node["test"] === null ? 0 : 1;
  if (node.type === "LogicalExpression") {
    return ["&&", "??", "||"].includes(String(node["operator"])) ? 1 : 0;
  }
  if (node.type === "AssignmentExpression") {
    return ["&&=", "??=", "||="].includes(String(node["operator"])) ? 1 : 0;
  }
  if (
    ((node.type === "OptionalCallExpression" || node.type === "OptionalMemberExpression")
      && node["optional"] === true)
    || ((node.type === "CallExpression" || node.type === "MemberExpression") && node["optional"] === true)
  ) return 1;
  return 0;
}

function functionComplexity(root: SyntaxNode): number {
  let complexity = 1;
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) visit(item);
      return;
    }
    const node = syntaxNode(value);
    if (!node || (node !== root && isFunction(node))) return;
    complexity += branchIncrement(node);
    for (const child of Object.values(node)) visit(child);
  };
  for (const child of Object.values(root)) visit(child);
  return complexity;
}

function physicalLines(source: string): number {
  if (source.length === 0) return 0;
  const lines = source.split(/\r\n|\r|\n/u).length;
  return /(?:\r\n|\r|\n)$/u.test(source) ? lines - 1 : lines;
}

function identifierName(value: unknown): string | null {
  const node = syntaxNode(value);
  if (!node) return null;
  if (node.type === "Identifier" && typeof node["name"] === "string") return node["name"];
  if (node.type === "PrivateName") {
    const nested = identifierName(node["id"]);
    return nested ? `#${nested}` : null;
  }
  if (
    (node.type === "StringLiteral" || node.type === "NumericLiteral" || node.type === "Literal")
    && (typeof node["value"] === "string" || typeof node["value"] === "number")
  ) return String(node["value"]);
  return null;
}

function expressionLabel(value: unknown): string | null {
  const node = syntaxNode(value);
  if (!node) return null;
  const direct = identifierName(node);
  if (direct) return direct;
  if (node.type === "ThisExpression") return "this";
  if (node.type === "Super") return "super";
  if (node.type === "MemberExpression" || node.type === "OptionalMemberExpression") {
    const object = expressionLabel(node["object"]);
    const property = identifierName(node["property"]);
    if (object && property) return `${object}.${property}`;
    return property ?? object;
  }
  if (node.type === "CallExpression" || node.type === "OptionalCallExpression") {
    const callee = expressionLabel(node["callee"]);
    return callee ? `${callee}()` : null;
  }
  return null;
}

interface IdentitySegment {
  kind: string;
  name: string;
}

function segment(kind: string, name: string): IdentitySegment {
  return {kind, name};
}

function encodeSegment(value: IdentitySegment): string {
  return `${encodeURIComponent(value.kind)}:${encodeURIComponent(value.name)}`;
}

function encodeIdentity(values: readonly IdentitySegment[]): string {
  return values.map(encodeSegment).join("/");
}

function literalLabel(value: unknown): string | null {
  const node = syntaxNode(value);
  if (!node) return null;
  return (node.type === "StringLiteral" || node.type === "Literal")
      && typeof node["value"] === "string"
    ? node["value"].replace(/\s+/gu, " ").trim().slice(0, 160)
    : null;
}

function methodSegment(node: SyntaxNode): IdentitySegment | null {
  const name = identifierName(node["key"]) ?? "anonymous";
  const methodKind = typeof node["kind"] === "string" ? node["kind"] : "method";
  if (node.type === "ClassMethod" || node.type === "ClassPrivateMethod") {
    const placement = node["static"] === true ? "static" : "instance";
    return segment(`class-${placement}-${methodKind}`, name);
  }
  return node.type === "ObjectMethod" ? segment(`object-${methodKind}`, name) : null;
}

function boundFunctionSegment(node: SyntaxNode, parent: SyntaxNode): IdentitySegment | null {
  if (parent?.type === "VariableDeclarator") {
    return segment(
      node.type === "ArrowFunctionExpression" ? "arrow-binding" : "function-binding",
      identifierName(parent["id"]) ?? "anonymous",
    );
  }
  if (parent?.type === "AssignmentExpression") {
    return segment("assigned-function", expressionLabel(parent["left"]) ?? "anonymous");
  }
  if (
    parent.type === "ClassProperty"
    || parent.type === "ClassPrivateProperty"
    || parent.type === "ClassAccessorProperty"
  ) {
    const placement = parent["static"] === true ? "static" : "instance";
    const visibility = parent.type === "ClassPrivateProperty" ? "private" : "public";
    return segment(
      `class-${placement}-${visibility}-field-function`,
      identifierName(parent["key"]) ?? "anonymous",
    );
  }
  if (parent.type === "ObjectProperty") {
    return segment("property-function", identifierName(parent["key"]) ?? "anonymous");
  }
  return null;
}

function callbackSegment(parent: SyntaxNode, parentKey: string): IdentitySegment {
  const argumentsValue = parent["arguments"];
  const title = Array.isArray(argumentsValue) ? literalLabel(argumentsValue[0]) : null;
  const callee = expressionLabel(parent["callee"]) ?? "call";
  return segment("callback", title ? `${callee}: ${title}` : `${callee}: ${parentKey}`);
}

function functionSegment(
  node: SyntaxNode,
  parent: SyntaxNode | null,
  parentKey: string,
): IdentitySegment {
  const ownName = identifierName(node["id"]);
  if (node.type === "FunctionDeclaration") {
    return segment("function-declaration", ownName ?? "anonymous");
  }
  const method = methodSegment(node);
  if (method) return method;
  if (ownName) return segment("function-expression", ownName);
  const methodName = identifierName(node["key"]);
  if (methodName) return segment(node.type, methodName);
  if (parent) {
    const bound = boundFunctionSegment(node, parent);
    if (bound) return bound;
  }
  if (parent?.type === "JSXExpressionContainer") return segment("jsx-function", parentKey);
  if (parent?.type === "CallExpression" || parent?.type === "OptionalCallExpression") {
    return callbackSegment(parent, parentKey);
  }
  return segment(`anonymous-${node.type}`, parentKey);
}

function classSegment(
  node: SyntaxNode,
  parent: SyntaxNode | null,
  parentKey: string,
): IdentitySegment {
  const ownName = identifierName(node["id"]);
  if (node.type === "ClassDeclaration") {
    return segment("class-declaration", ownName ?? "anonymous");
  }
  if (ownName) return segment("class-expression", ownName);
  if (parent?.type === "VariableDeclarator") {
    return segment("class-expression-binding", identifierName(parent["id"]) ?? "anonymous");
  }
  if (parent?.type === "ObjectProperty") {
    return segment("class-expression-object-property", identifierName(parent["key"]) ?? "anonymous");
  }
  if (
    parent?.type === "ClassProperty"
    || parent?.type === "ClassPrivateProperty"
    || parent?.type === "ClassAccessorProperty"
  ) {
    const placement = parent["static"] === true ? "static" : "instance";
    return segment(
      `class-expression-${placement}-class-property`,
      identifierName(parent["key"]) ?? "anonymous",
    );
  }
  if (parent?.type === "AssignmentExpression") {
    return segment("class-expression-assignment", expressionLabel(parent["left"]) ?? "anonymous");
  }
  if (parent?.type === "ExportDefaultDeclaration") return segment("export", "default-class");
  return segment(
    "anonymous-class-expression",
    parentKey,
  );
}

function objectSegment(parent: SyntaxNode | null, parentKey: string): IdentitySegment {
  if (parent?.type === "VariableDeclarator") {
    return segment("object-binding", identifierName(parent["id"]) ?? "anonymous");
  }
  if (parent?.type === "ObjectProperty" || parent?.type === "ClassProperty") {
    return segment("object-property", identifierName(parent["key"]) ?? "anonymous");
  }
  if (parent?.type === "AssignmentExpression") {
    return segment("assigned-object", expressionLabel(parent["left"]) ?? "anonymous");
  }
  if (parent?.type === "ExportDefaultDeclaration") return segment("export", "default-object");
  return segment("anonymous-object", parentKey);
}

function parseSource(path: string, source: string): SyntaxNode {
  const extension = extname(path);
  const plugins: ParserPlugin[] = ["decorators-legacy"];
  if ([".cts", ".mts", ".ts", ".tsx"].includes(extension)) plugins.push("typescript");
  if ([".jsx", ".tsx"].includes(extension)) plugins.push("jsx");
  return parse(source, {
    plugins,
    sourceFilename: path,
    sourceType: extension === ".cjs" ? "commonjs" : "unambiguous",
  }) as unknown as SyntaxNode;
}

function functionMetrics(path: string, source: string): FunctionMetric[] {
  if (!parsedExtensions.has(extname(path))) return [];
  const ast = parseSource(path, source);
  const metrics: FunctionMetric[] = [];
  const occurrences = new Map<string, number>();
  const seen = new Set<object>();

  const visit = (
    value: unknown,
    parent: SyntaxNode | null,
    parentKey: string,
    scope: readonly IdentitySegment[],
  ): void => {
    if (Array.isArray(value)) {
      value.forEach((item, index) => visit(
        item,
        parent,
        `${parentKey}[${String(index)}]`,
        scope,
      ));
      return;
    }
    const node = syntaxNode(value);
    if (!node || seen.has(node)) return;
    seen.add(node);

    let nextScope = scope;
    if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
      nextScope = [...scope, classSegment(node, parent, parentKey)];
    } else if (node.type === "ObjectExpression") {
      nextScope = [...scope, objectSegment(parent, parentKey)];
    }
    if (isFunction(node) && node.loc) {
      const identitySegment = functionSegment(node, parent, parentKey);
      const qualified = encodeIdentity([...nextScope, identitySegment]);
      const occurrence = (occurrences.get(qualified) ?? 0) + 1;
      occurrences.set(qualified, occurrence);
      const duplicate = segment("duplicate", String(occurrence));
      const id = occurrence === 1
        ? qualified
        : encodeIdentity([...nextScope, identitySegment, duplicate]);
      metrics.push({
        complexity: functionComplexity(node),
        id,
        line: node.loc.start.line,
        lines: node.loc.end.line - node.loc.start.line + 1,
      });
      nextScope = occurrence === 1
        ? [...nextScope, identitySegment]
        : [...nextScope, identitySegment, duplicate];
    }
    for (const [key, child] of Object.entries(node)) {
      visit(child, node, key, nextScope);
    }
  };
  visit(ast, null, "root", []);
  return metrics.sort((left, right) => codepointCompare(left.id, right.id));
}

function sourceMetrics(path: string, source: string): Omit<SourceMetrics, "path" | "test"> {
  const functions = functionMetrics(path, source);
  return {
    complexity: functions.reduce((maximum, metric) => Math.max(maximum, metric.complexity), 0),
    functionLines: functions.reduce((maximum, metric) => Math.max(maximum, metric.lines), 0),
    functions,
    lines: physicalLines(source),
  };
}

export function measuredPath(path: string): boolean {
  return measuredExtensions.has(extname(path)) && !generatedPathPattern.test(path);
}

function sourceFile(root: string, path: string): string {
  const canonicalRoot = realpathSync(root);
  let current = canonicalRoot;
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error("source path contains an unsafe segment");
    }
    current = join(current, segment);
    const metadata = lstatSync(current);
    if (metadata.isSymbolicLink()) throw new Error("source path must not contain symbolic links");
    const final = index === segments.length - 1;
    if ((!final && !metadata.isDirectory()) || (final && !metadata.isFile())) {
      throw new Error(final ? "source must be a regular file" : "source parent must be a directory");
    }
  }
  const canonical = realpathSync(current);
  const relation = relative(canonicalRoot, canonical);
  if (relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation)) {
    throw new Error("source resolves outside the repository");
  }
  return canonical;
}

export function measureMaintainability(root: string): {
  findings: MaintainabilityFinding[];
  metrics: SourceMetrics[];
} {
  const metrics: SourceMetrics[] = [];
  const findings: MaintainabilityFinding[] = [];
  for (const path of gitWorktreeFiles(root).filter(measuredPath)) {
    let absolutePath: string;
    try {
      absolutePath = sourceFile(root, path);
    } catch (error: unknown) {
      findings.push({
        detail: error instanceof Error ? error.message : String(error),
        path,
        rule: "source-not-regular",
      });
      continue;
    }
    let source: string;
    try {
      source = readFileSync(absolutePath, "utf8");
    } catch (error: unknown) {
      findings.push({
        detail: error instanceof Error ? error.message : String(error),
        path,
        rule: "source-read-error",
      });
      continue;
    }
    try {
      metrics.push({
        ...sourceMetrics(path, source),
        path,
        test: testPathPattern.test(path),
      });
    } catch (error: unknown) {
      findings.push({
        detail: error instanceof Error ? error.message : String(error),
        path,
        rule: "source-parse-error",
      });
    }
  }
  return {
    findings: findings.sort((left, right) => codepointCompare(left.path, right.path)),
    metrics: metrics.sort((left, right) => codepointCompare(left.path, right.path)),
  };
}
