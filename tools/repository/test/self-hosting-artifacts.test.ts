import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {
  copyFileSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-self-hosting-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

interface SourceIdentity {
  commit: string;
  lockfile_sha256: string;
  tree: string;
}

function git(root: string, ...argv: string[]): string {
  const result = spawnSync("git", ["-C", root, ...argv], {encoding: "utf8"});
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function sourceRepository(root: string): {identity: SourceIdentity; source: string} {
  const source = join(root, "source");
  for (const path of [
    "deploy/container/Dockerfile",
    "deploy/container/relay-entrypoint.sh",
    "deploy/container/sqlite-maintenance.mjs",
    "deploy/console/Dockerfile",
    "deploy/console/console-server.mjs",
  ]) {
    const destination = join(source, path);
    mkdirSync(resolve(destination, ".."), {recursive: true});
    copyFileSync(resolve(repositoryRoot, path), destination);
  }
  const lockfile = "{\"lockfileVersion\":3}\n";
  writeFileSync(join(source, "package-lock.json"), lockfile);
  git(source, "init", "--quiet");
  git(source, "config", "user.email", "fixture@example.invalid");
  git(source, "config", "user.name", "Fixture User");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "self-hosting fixture");
  return {
    identity: {
      commit: git(source, "rev-parse", "HEAD"),
      lockfile_sha256: sha256(lockfile),
      tree: git(source, "rev-parse", "HEAD^{tree}"),
    },
    source,
  };
}

function fixture(root: string): {
  candidate: string;
  console: string;
  source: string;
  sourceIdentity: SourceIdentity;
  tarball: Buffer;
} {
  const sourceRepositoryFixture = sourceRepository(root);
  const candidate = join(root, "candidate");
  const console = join(root, "console-dist");
  mkdirSync(candidate);
  mkdirSync(join(console, "assets"), {recursive: true});
  const tarball = Buffer.from("exact-candidate-bytes");
  const filename = "agent-commons-0.5.0-alpha.0.tgz";
  writeFileSync(join(candidate, filename), tarball);
  writeFileSync(join(candidate, "SHA256SUMS"), `${sha256(tarball)}  ${filename}\n`);
  writeFileSync(
    join(candidate, "RELEASE-CANDIDATE.json"),
    `${JSON.stringify({
      schema_version: 1,
      package: "agent-commons@0.5.0-alpha.0",
      source: sourceRepositoryFixture.identity,
      tarball: {bytes: tarball.length, name: filename, sha256: sha256(tarball)},
    })}\n`,
  );
  writeFileSync(join(console, "index.html"), "<!doctype html><div id=\"root\"></div>\n");
  writeFileSync(join(console, "assets", "app-abc123.js"), "console.log('fixture');\n");
  return {
    candidate,
    console,
    source: sourceRepositoryFixture.source,
    sourceIdentity: sourceRepositoryFixture.identity,
    tarball,
  };
}

function prepare(root: string, output: string): {
  result: ReturnType<typeof spawnSync>;
  values: ReturnType<typeof fixture>;
} {
  const values = fixture(root);
  const result = spawnSync(
    process.execPath,
    [
      resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
      "--candidate-dir",
      values.candidate,
      "--console-dist",
      values.console,
      "--output-dir",
      output,
      "--source-root",
      values.source,
    ],
    {cwd: repositoryRoot, encoding: "utf8", timeout: 10_000},
  );
  return {result, values};
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe("self-hosting artifacts", () => {
  it("prepares an immutable image context from exact candidate and Console bytes", () => {
    const root = temporaryDirectory();
    const output = join(root, "prepared");
    const {result, values} = prepare(root, output);
    expect(result.status, String(result.stderr)).toBe(0);
    const payload = JSON.parse(String(result.stdout)) as Record<string, unknown>;
    expect(payload).toMatchObject({ok: true, output, console_files: 2});
    expect(readFileSync(join(output, "agent-commons.tgz"))).toEqual(
      Buffer.from("exact-candidate-bytes"),
    );
    expect(readFileSync(join(output, "SHA256SUMS"), "utf8")).toBe(
      `${sha256("exact-candidate-bytes")}  agent-commons.tgz\n`,
    );
    const manifest = JSON.parse(
      readFileSync(join(output, "artifact-manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      format: "agent-commons-self-hosting-context",
      version: 2,
      source: values.sourceIdentity,
      package: {
        original_filename: "agent-commons-0.5.0-alpha.0.tgz",
        context_filename: "agent-commons.tgz",
        identity_manifest: "RELEASE-CANDIDATE.json",
        sha256: sha256("exact-candidate-bytes"),
      },
    });
    for (const required of [
      "RELEASE-CANDIDATE.json",
      "relay.Dockerfile",
      "relay-entrypoint.sh",
      "sqlite-maintenance.mjs",
      "console.Dockerfile",
      "console-server.mjs",
      "console-dist/index.html",
    ]) {
      expect(readFileSync(join(output, required)).length).toBeGreaterThan(0);
    }
  });

  it("fails closed for a tampered candidate or a symlinked Console asset", () => {
    const tamperedRoot = temporaryDirectory();
    const tampered = fixture(tamperedRoot);
    writeFileSync(join(tampered.candidate, "agent-commons-0.5.0-alpha.0.tgz"), "changed");
    const tamperedResult = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        tampered.candidate,
        "--console-dist",
        tampered.console,
        "--output-dir",
        join(tamperedRoot, "output"),
        "--source-root",
        tampered.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(tamperedResult.status).toBe(1);
    expect(String(tamperedResult.stderr)).toContain("checksum does not match");

    const linkedRoot = temporaryDirectory();
    const linked = fixture(linkedRoot);
    const target = join(linkedRoot, "outside.js");
    writeFileSync(target, "outside");
    symlinkSync(target, join(linked.console, "linked.js"));
    expect(readlinkSync(join(linked.console, "linked.js"))).toBe(target);
    const linkedResult = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        linked.candidate,
        "--console-dist",
        linked.console,
        "--output-dir",
        join(linkedRoot, "output"),
        "--source-root",
        linked.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(linkedResult.status).toBe(1);
    expect(String(linkedResult.stderr)).toContain("contains a symlink");
  });

  it("fails closed for a mismatched or dirty source worktree", () => {
    const root = temporaryDirectory();
    const first = fixture(join(root, "first"));
    const second = fixture(join(root, "second"));
    writeFileSync(join(second.source, "variant.txt"), "different source\n");
    git(second.source, "add", ".");
    git(second.source, "commit", "--quiet", "-m", "different source");
    const mismatch = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        first.candidate,
        "--console-dist",
        first.console,
        "--output-dir",
        join(root, "mismatch-output"),
        "--source-root",
        second.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(mismatch.status).toBe(1);
    expect(String(mismatch.stderr)).toContain("not built from the selected source worktree");

    writeFileSync(join(first.source, "package-lock.json"), "dirty\n");
    const dirty = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        first.candidate,
        "--console-dist",
        first.console,
        "--output-dir",
        join(root, "dirty-output"),
        "--source-root",
        first.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(dirty.status).toBe(1);
    expect(String(dirty.stderr)).toContain("clean and committed");
  });

  it("keeps tokens separate, Relay private, data durable, and tools offline in Compose", () => {
    const compose = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/compose.yaml"),
      "utf8",
    );
    expect(compose).toContain("COMMONS_RELAY_TOKEN_FILE: /run/secrets/commons_relay_token");
    expect(compose).toContain("COMMONS_CONSOLE_TOKEN_FILE: /run/secrets/commons_console_token");
    expect(compose).not.toMatch(/^\s+COMMONS_(RELAY|CONSOLE)_TOKEN:/mu);
    expect(compose).toContain("commons_data:/data");
    expect(compose).toContain("127.0.0.1:${COMMONS_CONSOLE_PORT:-8080}:8080");
    const relayService = compose.split("\n  console:")[0] ?? "";
    expect(relayService).not.toMatch(/^\s+ports:/mu);
    expect(compose.match(/user: "1000:1000"/gu)).toHaveLength(4);
    expect(compose.match(/stop_grace_period: 30s/gu)).toHaveLength(2);
    expect(compose.match(/network_mode: none/gu)).toHaveLength(2);
    expect(compose).toContain("commons_private:\n    internal: true");
    expect(compose).toContain("commons_edge:");
    expect(compose).toContain("command: [backup]");
    expect(compose).toContain("command: [restore]");
  });

  it("contains no source-pack command in the self-hosting build path", () => {
    const paths = [
      "deploy/container/Dockerfile",
      "deploy/console/Dockerfile",
      "deploy/self-hosting/prepare-context.mjs",
      "deploy/self-hosting/compose.yaml",
      "deploy/self-hosting/smoke.sh",
    ];
    for (const path of paths) {
      expect(readFileSync(resolve(repositoryRoot, path), "utf8")).not.toMatch(/npm\s+pack/u);
    }
  });

  it("proves restore with state written on both sides of the backup boundary", () => {
    const smoke = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/smoke.sh"),
      "utf8",
    );
    expect(smoke).toContain("before-backup-marker");
    expect(smoke).toContain("after-backup-marker");
    expect(smoke).toContain("pre-backup message was not restored");
    expect(smoke).toContain("post-backup message survived restore");
    expect(smoke).toContain('afterBody.error_code !== "message_not_found"');
  });
});
