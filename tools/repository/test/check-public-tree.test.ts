import {spawnSync} from "node:child_process";
import {chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {scanCurrentTree, scanGitHistory} from "../src/check-public-tree.ts";

const temporaryDirectories: string[] = [];

function git(root: string, ...argv: string[]): void {
  const result = spawnSync("git", argv, {cwd: root, encoding: "utf8"});
  if (result.status !== 0) throw new Error(result.stderr);
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-public-check-test-"));
  temporaryDirectories.push(root);
  git(root, "init", "--quiet");
  git(root, "config", "user.email", "fixture@example.invalid");
  git(root, "config", "user.name", "Fixture User");
  writeFileSync(join(root, "LICENSE"), "fixture license\n", "utf8");
  writeFileSync(join(root, "NOTICE"), "fixture notice\n", "utf8");
  mkdirSync(join(root, "tools", "repository"), {recursive: true});
  writeFileSync(
    join(root, "tools", "repository", "privacy-allowlist.json"),
    '{"schemaVersion":1,"exceptions":[]}\n',
    "utf8",
  );
  return root;
}

function policy(root: string): string {
  return join(root, "tools", "repository", "privacy-allowlist.json");
}

function commitAll(root: string, message: string): void {
  git(root, "add", ".");
  git(root, "commit", "--quiet", "-m", message);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("TypeScript public-tree and history checks", () => {
  it("reports high-confidence current findings without returning matched values", () => {
    const root = repository();
    const accessKey = ["AKIA", "1234567890ABCDEF"].join("");
    const privatePath = ["/Users", "private-owner", "repo"].join("/");
    const internalIp = ["10", "1", "2", "3"].join(".");
    writeFileSync(
      join(root, "unsafe.ts"),
      `const key = "${accessKey}";\nconst path = "${privatePath}";\nconst host = "${internalIp}";\n`,
      "utf8",
    );
    writeFileSync(join(root, ".env.production"), "value=true\n", "utf8");

    const result = scanCurrentTree(root, policy(root));
    expect(result.findings.map((item) => item.rule)).toEqual([
      "sensitive-filename",
      "aws-access-key",
      "non-documentation-ipv4",
      "private-absolute-path",
    ]);
    expect(JSON.stringify(result)).not.toContain(accessKey);
    expect(JSON.stringify(result)).not.toContain(privatePath);
  });

  it("detects npm and PyPI credentials, including npmrc assignment syntax", () => {
    const root = repository();
    const npmToken = ["npm_", "12345678901234567890123456789012"].join("");
    const pypiToken = ["pypi-", "AgEIcHlwaS5vcmcCJDExMjIzMzQ0NTU2Njc4"].join("");
    writeFileSync(
      join(root, ".npmrc.example"),
      `//registry.npmjs.org/:_authToken=${npmToken}\npassword=${pypiToken}\n`,
      "utf8",
    );

    const result = scanCurrentTree(root, policy(root));
    expect(result.findings.map((item) => item.rule)).toEqual([
      "assigned-credential",
      "assigned-credential",
      "npm-token",
      "pypi-token",
    ]);
    expect(JSON.stringify(result)).not.toContain(npmToken);
    expect(JSON.stringify(result)).not.toContain(pypiToken);
  });

  it("scans credentials hidden by NUL injection and UTF-16 encoding", () => {
    const root = repository();
    const firstToken = ["npm_", "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"].join("");
    const secondToken = ["npm_", "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB"].join("");
    writeFileSync(join(root, "nul.bin"), Buffer.from(firstToken.split("").join("\0"), "latin1"));
    writeFileSync(join(root, "utf16.bin"), Buffer.from(secondToken, "utf16le"));

    const result = scanCurrentTree(root, policy(root));
    expect(result.findings).toEqual([
      expect.objectContaining({path: "nul.bin", rule: "npm-token"}),
      expect.objectContaining({path: "utf16.bin", rule: "npm-token"}),
    ]);
  });

  it("fails closed for blobs larger than the configured scan bound", () => {
    const root = repository();
    writeFileSync(join(root, "large.bin"), Buffer.alloc(129, 0x61));

    expect(scanCurrentTree(root, policy(root), {maximumBlobBytes: 128}).findings).toEqual([
      expect.objectContaining({path: "large.bin", rule: "oversized-content"}),
    ]);
    commitAll(root, "add oversized fixture");
    expect(
      scanGitHistory(root, policy(root), {maximumBlobBytes: 128, requireRemote: false}).findings,
    ).toContainEqual(
      expect.objectContaining({path: "large.bin", rule: "oversized-content", scope: "history"}),
    );
  });

  it("requires exact digest-bound exceptions and rejects stale entries", () => {
    const root = repository();
    const accessKey = ["AKIA", "1234567890ABCDEF"].join("");
    writeFileSync(join(root, "fixture.ts"), `export const value = "${accessKey}";\n`, "utf8");
    const first = scanCurrentTree(root, policy(root));
    const finding = first.findings[0];
    expect(finding?.rule).toBe("aws-access-key");
    writeFileSync(
      policy(root),
      `${JSON.stringify(
        {
          schemaVersion: 1,
          exceptions: [
            {
              scope: "all",
              path: "fixture.ts",
              rule: "aws-access-key",
              matchSha256: finding?.match_sha256,
              reason: "Synthetic scanner test vector",
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    expect(scanCurrentTree(root, policy(root))).toMatchObject({findings: [], stale_exceptions: []});
    writeFileSync(join(root, "fixture.ts"), "export const value = 'clean';\n", "utf8");
    expect(scanCurrentTree(root, policy(root)).stale_exceptions).toHaveLength(1);
  });

  it("finds a deleted credential in reachable Git history", () => {
    const root = repository();
    const token = ["ghp_", "12345678901234567890"].join("");
    writeFileSync(join(root, "deleted.ts"), `export const token = "${token}";\n`, "utf8");
    commitAll(root, "add historical fixture");
    rmSync(join(root, "deleted.ts"));
    commitAll(root, "remove historical fixture");

    expect(scanCurrentTree(root, policy(root)).findings).toEqual([]);
    const history = scanGitHistory(root, policy(root), {requireRemote: false});
    expect(history.findings).toEqual([
      expect.objectContaining({path: "deleted.ts", rule: "github-token", scope: "history"}),
    ]);
    expect(JSON.stringify(history)).not.toContain(token);
  });

  it("scans commit messages, annotated tag messages, and ref names", () => {
    const root = repository();
    const commitToken = ["ghp_", "CCCCCCCCCCCCCCCCCCCCCCCC"].join("");
    const tagToken = ["pypi-", "DDDDDDDDDDDDDDDDDDDDDDDDDDDDDDDD"].join("");
    const refToken = ["npm_", "EEEEEEEEEEEEEEEEEEEEEEEEEEEEEEEE"].join("");
    writeFileSync(join(root, "fixture.txt"), "fixture\n", "utf8");
    commitAll(root, commitToken);
    git(root, "tag", "-a", "fixture-tag", "-m", tagToken);
    git(root, "branch", `fixture-${refToken}`);

    const result = scanGitHistory(root, policy(root), {requireRemote: false});
    expect(result.findings).toEqual(
      expect.arrayContaining([
        expect.objectContaining({path: expect.stringContaining("git-metadata/commit/"), rule: "github-token"}),
        expect.objectContaining({path: expect.stringContaining("git-metadata/tag/"), rule: "pypi-token"}),
        expect.objectContaining({path: expect.stringContaining("git-metadata/ref/"), rule: "npm-token"}),
      ]),
    );
    expect(JSON.stringify(result)).not.toContain(commitToken);
    expect(JSON.stringify(result)).not.toContain(tagToken);
    expect(JSON.stringify(result)).not.toContain(refToken);
  });

  it("refuses to report a complete history result for a shallow clone", () => {
    const origin = repository();
    writeFileSync(join(origin, "one.txt"), "one\n", "utf8");
    commitAll(origin, "first commit");
    writeFileSync(join(origin, "two.txt"), "two\n", "utf8");
    commitAll(origin, "second commit");
    const clone = mkdtempSync(join(tmpdir(), "commons-public-shallow-"));
    temporaryDirectories.push(clone);
    rmSync(clone, {recursive: true});
    const cloned = spawnSync(
      "git",
      ["clone", "--quiet", "--depth", "1", `file://${origin}`, clone],
      {encoding: "utf8"},
    );
    if (cloned.status !== 0) throw new Error(cloned.stderr);

    expect(() => scanGitHistory(clone, policy(clone))).toThrow(/non-shallow/u);
  });

  it("refuses a non-shallow clone whose remote fetch is limited to one branch", () => {
    const origin = repository();
    writeFileSync(join(origin, "one.txt"), "one\n", "utf8");
    commitAll(origin, "first commit");
    git(origin, "branch", "secondary");
    const currentBranch = spawnSync("git", ["branch", "--show-current"], {
      cwd: origin,
      encoding: "utf8",
    }).stdout.trim();
    const clone = mkdtempSync(join(tmpdir(), "commons-public-single-branch-"));
    temporaryDirectories.push(clone);
    rmSync(clone, {recursive: true});
    const cloned = spawnSync(
      "git",
      ["clone", "--quiet", "--single-branch", "--branch", currentBranch, `file://${origin}`, clone],
      {encoding: "utf8"},
    );
    if (cloned.status !== 0) throw new Error(cloned.stderr);

    expect(() => scanGitHistory(clone, policy(clone))).toThrow(/all-branch/u);
    git(
      clone,
      "config",
      "--replace-all",
      "remote.origin.fetch",
      "+refs/heads/*:refs/remotes/origin/*",
    );
    expect(() => scanGitHistory(clone, policy(clone))).toThrow(/do not match/u);
  });

  it("refuses a full clone after a remotely advertised tag is deleted locally", () => {
    const origin = repository();
    writeFileSync(join(origin, "one.txt"), "one\n", "utf8");
    commitAll(origin, "first commit");
    git(origin, "tag", "-a", "release-fixture", "-m", "Release fixture");
    const clone = mkdtempSync(join(tmpdir(), "commons-public-missing-tag-"));
    temporaryDirectories.push(clone);
    rmSync(clone, {recursive: true});
    const cloned = spawnSync("git", ["clone", "--quiet", `file://${origin}`, clone], {
      encoding: "utf8",
    });
    if (cloned.status !== 0) throw new Error(cloned.stderr);
    git(clone, "tag", "--delete", "release-fixture");

    expect(() => scanGitHistory(clone, policy(clone))).toThrow(/do not match/u);
  });

  it("allows loopback, unspecified, and documentation IPv4 ranges", () => {
    const root = repository();
    writeFileSync(
      join(root, "addresses.md"),
      "127.0.0.1 0.0.0.0 192.0.2.10 198.51.100.20 203.0.113.30 /home/node /home/node/.commons\n",
      "utf8",
    );
    expect(scanCurrentTree(root, policy(root)).findings).toEqual([]);
  });

  it.skipIf(process.platform === "win32")("scans tracked symlink targets as text", () => {
    const root = repository();
    const privateTarget = ["/Users", "private-owner", "credential"].join("/");
    symlinkSync(privateTarget, join(root, "private-link"));
    expect(scanCurrentTree(root, policy(root)).findings).toEqual([
      expect.objectContaining({path: "private-link", rule: "private-absolute-path"}),
    ]);
  });

  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "fails closed when a listed worktree file cannot be read",
    () => {
      const root = repository();
      const unreadable = join(root, "unreadable.txt");
      writeFileSync(unreadable, "fixture\n", "utf8");
      chmodSync(unreadable, 0o000);
      try {
        expect(() => scanCurrentTree(root, policy(root))).toThrow();
      } finally {
        chmodSync(unreadable, 0o600);
      }
    },
  );

  it.skipIf(process.platform === "win32")("rejects a symlinked privacy policy", () => {
    const root = repository();
    const external = mkdtempSync(join(tmpdir(), "commons-public-policy-"));
    temporaryDirectories.push(external);
    const externalPolicy = join(external, "policy.json");
    writeFileSync(externalPolicy, '{"schemaVersion":1,"exceptions":[]}\n', "utf8");
    rmSync(policy(root));
    symlinkSync(externalPolicy, policy(root));

    expect(() => scanCurrentTree(root, policy(root))).toThrow(/symbolic link/u);
  });
});
