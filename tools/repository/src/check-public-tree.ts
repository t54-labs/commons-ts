import {lstatSync, readFileSync, realpathSync} from "node:fs";
import {isAbsolute, relative, resolve, sep} from "node:path";
import {fileURLToPath} from "node:url";
import {parseArgs} from "node:util";
import {
  defaultRepositoryRoot,
  git,
  gitWorktreeFiles,
  isRegularFile,
  readWorktreeEntry,
  repositoryPath,
  sha256,
} from "./repository.ts";

type FindingScope = "current" | "history";
type PrivacyRule =
  | "assigned-credential"
  | "aws-access-key"
  | "credential-url"
  | "github-token"
  | "google-api-key"
  | "missing-license"
  | "missing-notice"
  | "npm-token"
  | "non-documentation-ipv4"
  | "openai-key"
  | "oversized-content"
  | "private-absolute-path"
  | "private-key"
  | "pypi-token"
  | "sensitive-filename"
  | "slack-token";

export interface PrivacyFinding {
  match_sha256: string;
  object_id?: string;
  path: string;
  rule: PrivacyRule;
  scope: FindingScope;
}

interface PrivacyException {
  matchSha256: string;
  path: string;
  reason: string;
  rule: PrivacyRule;
  scope: FindingScope | "all";
}

interface PrivacyPolicy {
  exceptions: PrivacyException[];
  schemaVersion: number;
}

export interface PrivacyScanResult {
  approved: PrivacyFinding[];
  findings: PrivacyFinding[];
  stale_exceptions: PrivacyException[];
}

export interface PrivacyScanOptions {
  maximumBlobBytes?: number;
  requireRemote?: boolean;
}

const sensitiveFilePatterns = [
  /(^|\/)\.env(?:\.|$)/u,
  /(^|\/)\.npmrc$/u,
  /(^|\/)\.npmrc\.private$/u,
  /(^|\/)\.pypirc$/u,
  /(^|\/)(?:id_rsa|id_ed25519)$/u,
  /\.(?:pem|key|p12|pfx|token|db|sqlite|sqlite3)$/iu,
  /(^|\/)(?:credentials?|secrets?)[^/]*\.json$/iu,
  /(^|\/)\.commons\//u,
];

const contentRules: ReadonlyArray<{rule: PrivacyRule; pattern: RegExp}> = [
  {rule: "private-key", pattern: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/gu},
  {rule: "aws-access-key", pattern: /AKIA[0-9A-Z]{16}/gu},
  {rule: "github-token", pattern: /gh[pousr]_[A-Za-z0-9]{20,}/gu},
  {rule: "slack-token", pattern: /xox[baprs]-[A-Za-z0-9-]{12,}/gu},
  {rule: "google-api-key", pattern: /AIza[0-9A-Za-z_-]{20,}/gu},
  {rule: "npm-token", pattern: /npm_[A-Za-z0-9]{20,}/gu},
  {rule: "pypi-token", pattern: /pypi-[A-Za-z0-9_-]{24,}/gu},
  {
    rule: "openai-key",
    pattern: /(?:sk-(?:proj|admin|svcacct)-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9]{32,})/gu,
  },
  {rule: "credential-url", pattern: /https?:\/\/[^\s/:]+:[^\s/@]+@/gu},
  {
    rule: "assigned-credential",
    pattern:
      /\b_?(?:api[_-]?key|access[_-]?token|auth[_-]?token|password|secret)\s*[:=]\s*["']?[A-Za-z0-9_./+=-]{12,}/giu,
  },
];

const privatePathPatterns = [
  /\/Users\/(?!(?:you|example)(?:\/|(?=[^A-Za-z0-9._-]|$)))[A-Za-z0-9._-]+/gu,
  /\/home\/(?!(?:user|example|node)(?:\/|(?=[^A-Za-z0-9._-]|$)))[A-Za-z0-9._-]+/gu,
  /file:\/\/(?:\/Users|\/home)\//gu,
];
const ipv4Pattern = /(?<![0-9.])(?:[0-9]{1,3}\.){3}[0-9]{1,3}(?![0-9.])/gu;
const defaultMaximumBlobBytes = 64 * 1024 * 1024;
const privacyRules = new Set<PrivacyRule>([
  "assigned-credential",
  "aws-access-key",
  "credential-url",
  "github-token",
  "google-api-key",
  "missing-license",
  "missing-notice",
  "npm-token",
  "non-documentation-ipv4",
  "openai-key",
  "oversized-content",
  "private-absolute-path",
  "private-key",
  "pypi-token",
  "sensitive-filename",
  "slack-token",
]);

function finding(
  scope: FindingScope,
  path: string,
  rule: PrivacyRule,
  matchedValue: string | Buffer,
  objectId?: string,
): PrivacyFinding {
  return {
    scope,
    path,
    rule,
    match_sha256: sha256(matchedValue),
    ...(objectId === undefined ? {} : {object_id: objectId}),
  };
}

function searchableContent(data: Buffer): string {
  // Latin-1 preserves every byte. Removing non-whitespace control bytes also
  // exposes ASCII credentials hidden with NUL injection or UTF-16 encoding.
  return data.toString("latin1").replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, "");
}

function allowedIpv4(value: string): boolean {
  const parts = value.split(".").map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return true;
  }
  const [first, second, third] = parts;
  if (first === 127 || parts.every((part) => part === 0)) return true;
  return (
    (first === 192 && second === 0 && third === 2) ||
    (first === 198 && second === 51 && third === 100) ||
    (first === 203 && second === 0 && third === 113)
  );
}

function pathFindings(scope: FindingScope, path: string, objectId?: string): PrivacyFinding[] {
  if (path.endsWith(".env.example")) return [];
  return sensitiveFilePatterns.some((pattern) => pattern.test(path))
    ? [finding(scope, path, "sensitive-filename", path, objectId)]
    : [];
}

function textFindings(
  scope: FindingScope,
  path: string,
  data: Buffer,
  maximumBlobBytes: number,
  objectId?: string,
): PrivacyFinding[] {
  if (data.length > maximumBlobBytes) {
    return [finding(scope, path, "oversized-content", data, objectId)];
  }
  const text = searchableContent(data);
  const findings: PrivacyFinding[] = [];
  for (const {rule, pattern} of contentRules) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (match[0]) findings.push(finding(scope, path, rule, match[0], objectId));
    }
  }
  for (const pattern of privatePathPatterns) {
    pattern.lastIndex = 0;
    for (const match of text.matchAll(pattern)) {
      if (match[0]) findings.push(finding(scope, path, "private-absolute-path", match[0], objectId));
    }
  }
  ipv4Pattern.lastIndex = 0;
  for (const match of text.matchAll(ipv4Pattern)) {
    const value = match[0];
    if (value && !allowedIpv4(value)) {
      findings.push(finding(scope, path, "non-documentation-ipv4", value, objectId));
    }
  }
  return findings;
}

function deduplicate(findings: PrivacyFinding[]): PrivacyFinding[] {
  const unique = new Map<string, PrivacyFinding>();
  for (const item of [...findings].sort((left, right) =>
    (left.object_id ?? "").localeCompare(right.object_id ?? ""),
  )) {
    const key = `${item.scope}\0${item.path}\0${item.rule}\0${item.match_sha256}`;
    if (!unique.has(key)) unique.set(key, item);
  }
  return [...unique.values()].sort((left, right) =>
    `${left.path}\0${left.rule}\0${left.match_sha256}\0${left.object_id ?? ""}`.localeCompare(
      `${right.path}\0${right.rule}\0${right.match_sha256}\0${right.object_id ?? ""}`,
    ),
  );
}

function containedRegularFile(root: string, path: string, label: string): string {
  const normalizedRoot = realpathSync(resolve(root));
  const normalizedPath = resolve(path);
  const status = lstatSync(normalizedPath);
  if (status.isSymbolicLink() || !status.isFile()) {
    throw new Error(`${label} must be a regular file, not a symbolic link`);
  }
  const realPath = realpathSync(normalizedPath);
  if (relativePathEscapes(normalizedRoot, realPath)) {
    throw new Error(`${label} must remain inside the repository`);
  }
  return realPath;
}

function readPolicy(root: string, path: string): PrivacyPolicy {
  const safePath = containedRegularFile(root, path, "privacy policy");
  const parsed = JSON.parse(readFileSync(safePath, "utf8")) as Partial<PrivacyPolicy>;
  if (parsed.schemaVersion !== 1 || !Array.isArray(parsed.exceptions)) {
    throw new Error("privacy allowlist must use schemaVersion 1 and an exceptions array");
  }
  for (const exception of parsed.exceptions) {
    if (
      !exception ||
      typeof exception.path !== "string" ||
      exception.path.length === 0 ||
      isAbsolute(exception.path) ||
      exception.path.includes("\\") ||
      exception.path.split("/").includes("..") ||
      /[\0\r\n]/u.test(exception.path) ||
      !privacyRules.has(exception.rule) ||
      !["all", "current", "history"].includes(exception.scope) ||
      !/^[a-f0-9]{64}$/u.test(exception.matchSha256) ||
      typeof exception.reason !== "string" ||
      exception.reason.trim().length < 12 ||
      /[\0\r\n]/u.test(exception.reason)
    ) {
      throw new Error("privacy allowlist contains an invalid exception");
    }
  }
  return parsed as PrivacyPolicy;
}

function applyPolicy(
  findings: PrivacyFinding[],
  policy: PrivacyPolicy,
  scope: FindingScope,
): PrivacyScanResult {
  const applicable = policy.exceptions.filter(
    (exception) => exception.scope === "all" || exception.scope === scope,
  );
  const exceptionKeys = new Set<string>();
  for (const exception of applicable) {
    const key = `${exception.path}\0${exception.rule}\0${exception.matchSha256}`;
    if (exceptionKeys.has(key)) throw new Error(`duplicate privacy exception: ${exception.path}`);
    exceptionKeys.add(key);
  }
  const approved: PrivacyFinding[] = [];
  const rejected: PrivacyFinding[] = [];
  const matchedExceptions = new Set<string>();
  for (const item of findings) {
    const key = `${item.path}\0${item.rule}\0${item.match_sha256}`;
    if (exceptionKeys.has(key)) {
      approved.push(item);
      matchedExceptions.add(key);
    } else {
      rejected.push(item);
    }
  }
  const stale = applicable.filter(
    (exception) =>
      !matchedExceptions.has(`${exception.path}\0${exception.rule}\0${exception.matchSha256}`),
  );
  return {approved, findings: rejected, stale_exceptions: stale};
}

export function scanCurrentTree(
  root: string,
  policyPath: string,
  options: PrivacyScanOptions = {},
): PrivacyScanResult {
  const normalizedRoot = resolve(root);
  const maximumBlobBytes = options.maximumBlobBytes ?? defaultMaximumBlobBytes;
  if (!Number.isSafeInteger(maximumBlobBytes) || maximumBlobBytes < 1) {
    throw new Error("maximumBlobBytes must be a positive safe integer");
  }
  const findings: PrivacyFinding[] = [];
  for (const path of gitWorktreeFiles(normalizedRoot)) {
    findings.push(...pathFindings("current", path));
    const absolute = repositoryPath(normalizedRoot, path);
    const data = readWorktreeEntry(absolute);
    if (data) findings.push(...textFindings("current", path, data, maximumBlobBytes));
  }
  if (!isRegularFile(resolve(normalizedRoot, "LICENSE"))) {
    findings.push(finding("current", "LICENSE", "missing-license", "missing"));
  }
  if (!isRegularFile(resolve(normalizedRoot, "NOTICE"))) {
    findings.push(finding("current", "NOTICE", "missing-notice", "missing"));
  }
  return applyPolicy(deduplicate(findings), readPolicy(normalizedRoot, policyPath), "current");
}

function advertisedRemoteRefs(root: string, remote: string): Map<string, string> {
  const output = git(root, ["ls-remote", "--heads", "--tags", remote], {
    maxBuffer: 32 * 1024 * 1024,
    redactError: true,
    timeoutMs: 60_000,
  });
  const refs = new Map<string, string>();
  for (const line of output.toString("utf8").trim().split("\n").filter(Boolean)) {
    const match = /^([a-f0-9]+)\t(refs\/(?:heads|tags)\/.+)$/u.exec(line);
    if (!match?.[1] || !match[2] || match[2].endsWith("^{}")) continue;
    refs.set(match[2], match[1]);
  }
  return refs;
}

function localRemoteRefs(root: string, remote: string): Map<string, string> {
  const output = git(root, [
    "for-each-ref",
    "--format=%(objectname) %(refname)",
    `refs/remotes/${remote}`,
    "refs/tags",
  ]);
  const refs = new Map<string, string>();
  for (const line of output.toString("utf8").trim().split("\n").filter(Boolean)) {
    const match = /^([a-f0-9]+) (refs\/.+)$/u.exec(line);
    if (match?.[1] && match[2]) refs.set(match[2], match[1]);
  }
  return refs;
}

function assertRemoteRefsMatch(root: string, remote: string): void {
  const advertised = advertisedRemoteRefs(root, remote);
  const local = localRemoteRefs(root, remote);
  for (const [ref, objectId] of advertised) {
    const localRef = ref.startsWith("refs/heads/")
      ? `refs/remotes/${remote}/${ref.slice("refs/heads/".length)}`
      : ref;
    if (local.get(localRef) !== objectId) {
      throw new Error(`history scan local refs do not match configured remote ${remote}`);
    }
  }
}

function assertCompleteHistory(root: string, requireRemote: boolean): void {
  const shallow = git(root, ["rev-parse", "--is-shallow-repository"])
    .toString("utf8")
    .trim();
  if (shallow !== "false") {
    throw new Error("history scan requires a complete, non-shallow Git repository");
  }

  const objectListing = git(root, [
    "rev-list",
    "--objects",
    "--all",
    "--no-object-names",
    "--missing=print",
  ])
    .toString("utf8");
  if (/(?:^|\n)\?/u.test(objectListing)) {
    throw new Error("history scan requires every reachable Git object to be available locally");
  }

  const remotes = git(root, ["remote"]).toString("utf8").trim().split("\n").filter(Boolean);
  if (remotes.length === 0) {
    if (requireRemote) throw new Error("history scan requires a configured remote");
    return;
  }
  const remoteRefs = git(root, ["for-each-ref", "--format=%(refname)", "refs/remotes"])
    .toString("utf8")
    .split("\n")
    .filter(Boolean);
  for (const remote of remotes) {
    if (!remoteRefs.some((ref) => ref.startsWith(`refs/remotes/${remote}/`))) {
      throw new Error(`history scan requires fetched refs for configured remote ${remote}`);
    }
    const fetchSpecs = git(root, ["config", "--get-all", `remote.${remote}.fetch`])
      .toString("utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    const fullBranchFetch = fetchSpecs.some((spec) => {
      const normalized = spec.startsWith("+") ? spec.slice(1) : spec;
      return (
        normalized === `refs/heads/*:refs/remotes/${remote}/*` ||
        normalized === "refs/*:refs/*"
      );
    });
    if (!fullBranchFetch || fetchSpecs.some((spec) => /^\^refs\/(?:heads|tags)\//u.test(spec))) {
      throw new Error(`history scan requires an unfiltered all-branch fetch for remote ${remote}`);
    }
    const tagOptions = git(root, ["config", "--get-all", `remote.${remote}.tagOpt`], {
      allowedExitCodes: [1],
    })
      .toString("utf8")
      .trim()
      .split("\n")
      .filter(Boolean);
    if (tagOptions.includes("--no-tags")) {
      throw new Error(`history scan requires tags to be fetched for remote ${remote}`);
    }
    assertRemoteRefsMatch(root, remote);
  }
}

type GitObjectType = "blob" | "commit" | "tag" | "tree";

interface GitObjectMetadata {
  size: number;
  type: GitObjectType;
}

function reachableObjectMetadata(root: string): Map<string, GitObjectMetadata> {
  const objectIds = git(root, ["rev-list", "--objects", "--all", "--no-object-names"])
    .toString("utf8")
    .trim()
    .split("\n")
    .filter(Boolean);
  if (objectIds.length === 0) return new Map();
  const output = git(root, ["cat-file", "--batch-check=%(objectname) %(objecttype) %(objectsize)"], {
    input: `${objectIds.join("\n")}\n`,
    maxBuffer: Math.max(1024 * 1024, objectIds.length * 160),
    timeoutMs: 120_000,
  });
  const metadata = new Map<string, GitObjectMetadata>();
  for (const line of output.toString("utf8").trim().split("\n").filter(Boolean)) {
    const match = /^([a-f0-9]+) (blob|commit|tag|tree) (\d+)$/u.exec(line);
    if (!match?.[1] || !match[2] || !match[3]) {
      throw new Error("unexpected git cat-file batch-check response");
    }
    const size = Number(match[3]);
    if (!Number.isSafeInteger(size) || size < 0) throw new Error("invalid Git object size");
    metadata.set(match[1], {size, type: match[2] as GitObjectType});
  }
  if (metadata.size !== objectIds.length) {
    throw new Error("git cat-file batch-check omitted a reachable object");
  }
  return metadata;
}

function reachableBlobs(
  root: string,
  metadata: ReadonlyMap<string, GitObjectMetadata>,
): Map<string, Set<string>> {
  const blobs = new Map<string, Set<string>>();
  const rawEntries = git(root, [
    "log",
    "--all",
    "--raw",
    "--no-renames",
    "--no-abbrev",
    "-z",
    "--format=",
  ])
    .toString("utf8")
    .split("\0");
  for (let index = 0; index + 1 < rawEntries.length; index += 2) {
    const header = rawEntries[index];
    const path = rawEntries[index + 1];
    if (!header || !path) continue;
    const match = /^:(\d+) (\d+) ([a-f0-9]+) ([a-f0-9]+) [A-Z][0-9]*$/u.exec(header);
    if (!match?.[1] || !match[2] || !match[3] || !match[4]) {
      throw new Error("unexpected git raw-history response");
    }
    for (const [mode, objectId] of [
      [match[1], match[3]],
      [match[2], match[4]],
    ] as const) {
      if (/^0+$/u.test(objectId) || mode === "160000" || metadata.get(objectId)?.type !== "blob") {
        continue;
      }
      const paths = blobs.get(objectId) ?? new Set<string>();
      paths.add(path);
      blobs.set(objectId, paths);
    }
  }
  for (const [objectId, object] of metadata) {
    if (object.type === "blob" && !blobs.has(objectId)) {
      blobs.set(objectId, new Set([`git-metadata/blob/${objectId}`]));
    }
  }
  return blobs;
}

function objectChunks(
  objectIds: readonly string[],
  metadata: ReadonlyMap<string, GitObjectMetadata>,
  targetBytes = 32 * 1024 * 1024,
): string[][] {
  const chunks: string[][] = [];
  let chunk: string[] = [];
  let chunkBytes = 0;
  for (const objectId of objectIds) {
    const size = metadata.get(objectId)?.size;
    if (size === undefined) throw new Error(`missing Git object size for ${objectId}`);
    if (chunk.length > 0 && chunkBytes + size > targetBytes) {
      chunks.push(chunk);
      chunk = [];
      chunkBytes = 0;
    }
    chunk.push(objectId);
    chunkBytes += size;
  }
  if (chunk.length > 0) chunks.push(chunk);
  return chunks;
}

function readObjectBatch(
  root: string,
  objectIds: readonly string[],
  expectedBytes: number,
  metadata: ReadonlyMap<string, GitObjectMetadata>,
): Map<string, Buffer> {
  if (objectIds.length === 0) return new Map();
  const output = git(
    root,
    ["cat-file", "--batch"],
    {
      input: `${objectIds.join("\n")}\n`,
      maxBuffer: expectedBytes + objectIds.length * 160 + 1024,
      timeoutMs: 120_000,
    },
  );
  const objects = new Map<string, Buffer>();
  let offset = 0;
  for (const expectedObjectId of objectIds) {
    const newline = output.indexOf(0x0a, offset);
    if (newline === -1) throw new Error("git cat-file batch response ended before its header");
    const header = output.subarray(offset, newline).toString("utf8");
    const match = /^([a-f0-9]+) (blob|commit|tag|tree) (\d+)$/u.exec(header);
    const expectedMetadata = metadata.get(expectedObjectId);
    if (
      !match?.[1] ||
      !match[2] ||
      !match[3] ||
      !expectedMetadata ||
      match[1] !== expectedObjectId ||
      match[2] !== expectedMetadata.type
    ) {
      throw new Error(`unexpected git cat-file header: ${header}`);
    }
    const size = Number(match[3]);
    const start = newline + 1;
    const end = start + size;
    if (!Number.isSafeInteger(size) || end >= output.length || output[end] !== 0x0a) {
      throw new Error(`invalid git cat-file payload for ${expectedObjectId}`);
    }
    objects.set(expectedObjectId, output.subarray(start, end));
    offset = end + 1;
  }
  return objects;
}

function metadataMessage(data: Buffer): Buffer {
  const separator = data.indexOf(Buffer.from("\n\n", "utf8"));
  return separator === -1 ? Buffer.alloc(0) : data.subarray(separator + 2);
}

function historyMetadataFindings(
  root: string,
  metadata: ReadonlyMap<string, GitObjectMetadata>,
  maximumBlobBytes: number,
): PrivacyFinding[] {
  const findings: PrivacyFinding[] = [];
  const messageObjectIds = [...metadata]
    .filter(([, object]) => ["commit", "tag"].includes(object.type))
    .map(([objectId]) => objectId)
    .sort();
  const scannable = messageObjectIds.filter((objectId) => {
    const object = metadata.get(objectId);
    if (!object) throw new Error(`missing Git metadata for ${objectId}`);
    const path = `git-metadata/${object.type}/${objectId}`;
    if (object.size > maximumBlobBytes) {
      findings.push(
        finding("history", path, "oversized-content", `${objectId}:${object.size}`, objectId),
      );
      return false;
    }
    return true;
  });
  for (const chunk of objectChunks(scannable, metadata)) {
    const expectedBytes = chunk.reduce(
      (total, objectId) => total + (metadata.get(objectId)?.size ?? 0),
      0,
    );
    const objects = readObjectBatch(root, chunk, expectedBytes, metadata);
    for (const objectId of chunk) {
      const object = metadata.get(objectId);
      const data = objects.get(objectId);
      if (!object || !data) throw new Error(`missing metadata object payload for ${objectId}`);
      findings.push(
        ...textFindings(
          "history",
          `git-metadata/${object.type}/${objectId}`,
          metadataMessage(data),
          maximumBlobBytes,
          objectId,
        ),
      );
    }
  }

  const refs = git(root, ["for-each-ref", "--format=%(refname)"])
    .toString("utf8")
    .split("\n")
    .filter(Boolean);
  for (const ref of refs) {
    findings.push(
      ...textFindings(
        "history",
        `git-metadata/ref/${sha256(ref)}`,
        Buffer.from(ref, "utf8"),
        maximumBlobBytes,
      ),
    );
  }
  return findings;
}

export function scanGitHistory(
  root: string,
  policyPath: string,
  options: PrivacyScanOptions = {},
): PrivacyScanResult {
  const normalizedRoot = resolve(root);
  const maximumBlobBytes = options.maximumBlobBytes ?? defaultMaximumBlobBytes;
  if (!Number.isSafeInteger(maximumBlobBytes) || maximumBlobBytes < 1) {
    throw new Error("maximumBlobBytes must be a positive safe integer");
  }
  assertCompleteHistory(normalizedRoot, options.requireRemote ?? true);
  const metadata = reachableObjectMetadata(normalizedRoot);
  const objectPaths = reachableBlobs(normalizedRoot, metadata);
  const objectIds = [...objectPaths.keys()].sort();
  const findings: PrivacyFinding[] = historyMetadataFindings(
    normalizedRoot,
    metadata,
    maximumBlobBytes,
  );
  const scannableObjectIds: string[] = [];
  for (const objectId of objectIds) {
    const paths = objectPaths.get(objectId);
    const size = metadata.get(objectId)?.size;
    if (!paths || size === undefined) throw new Error(`missing history metadata for ${objectId}`);
    for (const path of paths) {
      findings.push(...pathFindings("history", path, objectId));
      if (size > maximumBlobBytes) {
        findings.push(
          finding("history", path, "oversized-content", `${objectId}:${size}`, objectId),
        );
      }
    }
    if (size <= maximumBlobBytes) scannableObjectIds.push(objectId);
  }
  for (const chunk of objectChunks(scannableObjectIds, metadata)) {
    const expectedBytes = chunk.reduce(
      (total, objectId) => total + (metadata.get(objectId)?.size ?? 0),
      0,
    );
    const objects = readObjectBatch(normalizedRoot, chunk, expectedBytes, metadata);
    for (const objectId of chunk) {
      const data = objects.get(objectId);
      const paths = objectPaths.get(objectId);
      if (!data || !paths) throw new Error(`missing batch payload for ${objectId}`);
      for (const path of paths) {
        findings.push(...textFindings("history", path, data, maximumBlobBytes, objectId));
      }
    }
  }
  return applyPolicy(deduplicate(findings), readPolicy(normalizedRoot, policyPath), "history");
}

function main(): void {
  const {values} = parseArgs({
    options: {
      history: {type: "boolean", default: false},
      json: {type: "boolean", default: false},
      policy: {type: "string"},
      root: {type: "string"},
    },
    strict: true,
  });
  const root = resolve(values.root ?? defaultRepositoryRoot());
  const policyPath = resolve(
    values.policy ?? repositoryPath(root, "tools/repository/privacy-allowlist.json"),
  );
  if (isAbsolute(policyPath) && relativePathEscapes(root, policyPath)) {
    throw new Error("privacy policy must remain inside the repository");
  }
  const result = values.history
    ? scanGitHistory(root, policyPath)
    : scanCurrentTree(root, policyPath);
  if (values.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.findings.length === 0 && result.stale_exceptions.length === 0) {
    process.stdout.write(
      `Public ${values.history ? "history" : "tree"} checks passed (${result.approved.length} reviewed exceptions).\n`,
    );
  } else {
    for (const item of result.findings) {
      process.stderr.write(
        `ERROR: ${item.scope}:${JSON.stringify(item.path)}: ${item.rule} [match sha256 ${item.match_sha256}]\n`,
      );
    }
    for (const exception of result.stale_exceptions) {
      process.stderr.write(
        `ERROR: stale privacy exception: ${JSON.stringify(exception.path)}: ${exception.rule} [match sha256 ${exception.matchSha256}]\n`,
      );
    }
  }
  if (result.findings.length > 0 || result.stale_exceptions.length > 0) process.exitCode = 1;
}

function relativePathEscapes(root: string, path: string): boolean {
  const relation = relative(resolve(root), resolve(path));
  return relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
