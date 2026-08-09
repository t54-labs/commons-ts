import {existsSync, lstatSync, readFileSync, realpathSync} from "node:fs";
import {extname, isAbsolute, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {fromMarkdown} from "mdast-util-from-markdown";
import {
  defaultRepositoryRoot,
  gitWorktreeFiles,
  repositoryPath,
  sha256,
} from "./repository.ts";

export interface DocumentationFinding {
  path: string;
  rule:
    | "link-escape"
    | "markdown-parse-error"
    | "missing-link"
    | "private-absolute-path"
    | "unsafe-document-entry";
  target_sha256?: string;
}

const privatePathPatterns = [
  /\/Users\/(?!(?:you|example)(?:\/|(?=[^A-Za-z0-9._-]|$)))[A-Za-z0-9._-]+/gu,
  /\/home\/(?!(?:user|example|node)(?:\/|(?=[^A-Za-z0-9._-]|$)))[A-Za-z0-9._-]+/gu,
  /file:\/\/(?:\/Users|\/home)\//gu,
];

interface MarkdownNode {
  children?: MarkdownNode[];
  type: string;
  url?: unknown;
  value?: unknown;
}

function htmlLinkTargets(html: string): string[] {
  const targets: string[] = [];
  const attributePattern =
    /\b(?:href|poster|src|xlink:href)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
  for (const match of html.matchAll(attributePattern)) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target) targets.push(target);
  }
  const srcsetPattern = /\bsrcset\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/giu;
  for (const match of html.matchAll(srcsetPattern)) {
    const value = match[1] ?? match[2] ?? match[3];
    for (const candidate of value?.split(",") ?? []) {
      const target = candidate.trim().split(/\s+/u, 1)[0];
      if (target) targets.push(target);
    }
  }
  const cssPattern = /\burl\(\s*(?:"([^"]*)"|'([^']*)'|([^\s"')]+))\s*\)/giu;
  for (const match of html.matchAll(cssPattern)) {
    const target = match[1] ?? match[2] ?? match[3];
    if (target) targets.push(target);
  }
  return targets;
}

export function markdownLinkTargets(markdown: string): string[] {
  const tree = fromMarkdown(markdown) as MarkdownNode;
  const targets: string[] = [];
  const visit = (node: MarkdownNode): void => {
    if (["definition", "image", "link"].includes(node.type) && typeof node.url === "string") {
      targets.push(node.url);
    }
    if (node.type === "html" && typeof node.value === "string") {
      targets.push(...htmlLinkTargets(node.value));
    }
    for (const child of node.children ?? []) visit(child);
  };
  visit(tree);
  return targets;
}

function documentationFiles(root: string): string[] {
  return gitWorktreeFiles(root).filter((path) => extname(path).toLowerCase() === ".md");
}

function localTarget(target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith("//")) return null;
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/u.test(trimmed)) return null;
  const withoutFragment = trimmed.split("#", 1)[0]?.split("?", 1)[0] ?? "";
  if (!withoutFragment) return null;
  try {
    return decodeURI(withoutFragment);
  } catch {
    return withoutFragment;
  }
}

export function scanDocumentation(root: string): DocumentationFinding[] {
  const normalizedRoot = resolve(root);
  const realRoot = realpathSync(normalizedRoot);
  const findings: DocumentationFinding[] = [];
  const markdownFiles = documentationFiles(normalizedRoot);
  for (const repositoryRelative of markdownFiles) {
    const path = repositoryPath(normalizedRoot, repositoryRelative);
    let realDocument: string;
    try {
      const status = lstatSync(path);
      realDocument = realpathSync(path);
      if (
        status.isSymbolicLink() ||
        !status.isFile() ||
        relativePathEscapes(realRoot, realDocument)
      ) {
        findings.push({path: repositoryRelative, rule: "unsafe-document-entry"});
        continue;
      }
    } catch {
      findings.push({path: repositoryRelative, rule: "unsafe-document-entry"});
      continue;
    }
    const markdown = readFileSync(realDocument, "utf8");
    for (const pattern of privatePathPatterns) {
      pattern.lastIndex = 0;
      if (pattern.test(markdown)) {
        findings.push({path: repositoryRelative, rule: "private-absolute-path"});
      }
    }
    let targets: string[];
    try {
      targets = markdownLinkTargets(markdown);
    } catch {
      findings.push({path: repositoryRelative, rule: "markdown-parse-error"});
      continue;
    }
    for (const rawTarget of targets) {
      const target = localTarget(rawTarget);
      if (!target) continue;
      let candidate: string;
      try {
        candidate = repositoryPath(normalizedRoot, resolve(path, "..", target));
      } catch {
        findings.push({
          path: repositoryRelative,
          rule: "link-escape",
          target_sha256: sha256(rawTarget),
        });
        continue;
      }
      if (!existsSync(candidate)) {
        findings.push({
          path: repositoryRelative,
          rule: "missing-link",
          target_sha256: sha256(rawTarget),
        });
        continue;
      }
      try {
        if (relativePathEscapes(realRoot, realpathSync(candidate))) {
          findings.push({
            path: repositoryRelative,
            rule: "link-escape",
            target_sha256: sha256(rawTarget),
          });
        }
      } catch {
        findings.push({
          path: repositoryRelative,
          rule: "missing-link",
          target_sha256: sha256(rawTarget),
        });
      }
    }
  }
  return findings.sort((left, right) =>
    `${left.path}\0${left.rule}\0${left.target_sha256 ?? ""}`.localeCompare(
      `${right.path}\0${right.rule}\0${right.target_sha256 ?? ""}`,
    ),
  );
}

function main(): void {
  const {values} = parseArgs({
    options: {root: {type: "string"}, json: {type: "boolean", default: false}},
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const findings = scanDocumentation(root);
  if (values.json) {
    process.stdout.write(
      `${JSON.stringify({findings, markdown_files: documentationFiles(root).length}, null, 2)}\n`,
    );
  } else if (findings.length === 0) {
    process.stdout.write("Documentation checks passed.\n");
  } else {
    for (const finding of findings) {
      process.stderr.write(
        `ERROR: ${JSON.stringify(finding.path)}: ${finding.rule}${finding.target_sha256 ? ` [target sha256 ${finding.target_sha256}]` : ""}\n`,
      );
    }
  }
  if (findings.length > 0) process.exitCode = 1;
}

function relativePathEscapes(root: string, path: string): boolean {
  const relation = relative(resolve(root), resolve(path));
  return relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
