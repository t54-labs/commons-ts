import {createHash} from "node:crypto";
import {spawn, spawnSync, type ChildProcess} from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  linkSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {basename, dirname, join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {c as createTar} from "tar";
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

function sha512Integrity(value: string): string {
  return `sha512-${createHash("sha512").update(value).digest("base64")}`;
}

async function processResult(child: ChildProcess): Promise<{code: number | null; stderr: string}> {
  let stderr = "";
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => {
    stderr += chunk;
  });
  const code = await new Promise<number | null>((resolveExit, reject) => {
    const timeout = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error("child process did not exit"));
    }, 30_000);
    child.once("error", (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once("exit", (exitCode) => {
      clearTimeout(timeout);
      resolveExit(exitCode);
    });
  });
  return {code, stderr};
}

const packageManifest = {
  name: "agent-commons",
  version: "0.5.0-alpha.0",
  license: "Apache-2.0",
  type: "module",
  bin: {commons: "dist/cli/commons.js", commonsd: "dist/cli/commonsd.js"},
  engines: {node: ">=24 <25", npm: ">=11.5.1 <13"},
  dependencies: {"fixture-a": "1.0.0"},
  optionalDependencies: {"fixture-optional": "2.0.0"},
};

function fixtureLock(): Record<string, unknown> {
  return {
    name: "fixture-workspace",
    version: "0.0.0",
    lockfileVersion: 3,
    requires: true,
    packages: {
      "": {name: "fixture-workspace", version: "0.0.0", workspaces: ["packages/*"]},
      "node_modules/fixture-a": {
        version: "1.0.0",
        resolved: "https://registry.npmjs.org/fixture-a/-/fixture-a-1.0.0.tgz",
        integrity: sha512Integrity("fixture-a"),
        dependencies: {"fixture-b": "1.1.0"},
      },
      "node_modules/fixture-b": {
        version: "1.1.0",
        resolved: "https://registry.npmjs.org/fixture-b/-/fixture-b-1.1.0.tgz",
        integrity: sha512Integrity("fixture-b"),
      },
      "node_modules/fixture-optional": {
        version: "2.0.0",
        resolved: "https://registry.npmjs.org/fixture-optional/-/fixture-optional-2.0.0.tgz",
        integrity: sha512Integrity("fixture-optional"),
        optional: true,
      },
      "node_modules/unrelated-dev-tool": {
        version: "9.9.9",
        resolved: "https://registry.npmjs.org/unrelated-dev-tool/-/unrelated-dev-tool-9.9.9.tgz",
        integrity: sha512Integrity("unrelated-dev-tool"),
        dev: true,
      },
      "packages/agent-commons": {
        version: packageManifest.version,
        license: packageManifest.license,
        dependencies: packageManifest.dependencies,
        optionalDependencies: packageManifest.optionalDependencies,
        bin: packageManifest.bin,
        engines: packageManifest.engines,
      },
    },
  };
}

interface SourceIdentity {
  commit: string;
  lockfile_sha256: string;
  tree: string;
}

interface MutablePackageLock {
  packages: Record<string, Record<string, unknown>>;
}

function git(root: string, ...argv: string[]): string {
  const result = spawnSync("git", ["-C", root, ...argv], {encoding: "utf8"});
  if (result.status !== 0) throw new Error(result.stderr);
  return result.stdout.trim();
}

function sourceIdentity(source: string): SourceIdentity {
  const lockfile = readFileSync(join(source, "package-lock.json"));
  return {
    commit: git(source, "rev-parse", "HEAD"),
    lockfile_sha256: sha256(lockfile),
    tree: git(source, "rev-parse", "HEAD^{tree}"),
  };
}

function sourceRepository(root: string): {identity: SourceIdentity; source: string} {
  const source = join(root, "source");
  for (const path of [
    "deploy/container/Dockerfile",
    "deploy/container/relay-entrypoint.sh",
    "deploy/container/sqlite-maintenance.mjs",
    "deploy/console/Dockerfile",
    "deploy/console/console-server.mjs",
    "deploy/self-hosting/.env.example",
    "deploy/self-hosting/README.md",
    "deploy/self-hosting/compose.yaml",
    "deploy/self-hosting/preflight.mjs",
    "deploy/self-hosting/smoke.sh",
    "deploy/self-hosting/tls-smoke-proxy.mjs",
  ]) {
    const destination = join(source, path);
    mkdirSync(resolve(destination, ".."), {recursive: true});
    copyFileSync(resolve(repositoryRoot, path), destination);
  }
  const packageRoot = join(source, "packages", "agent-commons");
  mkdirSync(packageRoot, {recursive: true});
  writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify(packageManifest, null, 2)}\n`);
  const lockfile = `${JSON.stringify(fixtureLock(), null, 2)}\n`;
  writeFileSync(join(source, "package-lock.json"), lockfile);
  git(source, "init", "--quiet");
  git(source, "config", "user.email", "fixture@example.invalid");
  git(source, "config", "user.name", "Fixture User");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "self-hosting fixture");
  return {identity: sourceIdentity(source), source};
}

function candidateTarball(root: string): Buffer {
  const archiveRoot = join(root, "archive");
  const packageRoot = join(archiveRoot, "package");
  const tarball = join(root, "candidate.tgz");
  mkdirSync(packageRoot, {recursive: true});
  writeFileSync(join(packageRoot, "package.json"), `${JSON.stringify(packageManifest, null, 2)}\n`);
  createTar(
    {cwd: archiveRoot, file: tarball, gzip: true, noMtime: true, portable: true, sync: true},
    ["package/package.json"],
  );
  return readFileSync(tarball);
}

function consoleManifest(source: SourceIdentity, console: string): Record<string, unknown> {
  const paths = ["assets/app-abc123.js", "index.html"];
  return {
    schema_version: 1,
    artifact: "agent-commons-console",
    package: "@agent-commons/console@0.5.0-alpha.0",
    source,
    build: {
      command: "npm run build --workspace @agent-commons/console",
      node: "v24.14.0",
      npm: "11.19.0",
    },
    files: paths.map((path) => ({
      path,
      sha256: sha256(readFileSync(join(console, path))),
      size_bytes: statSync(join(console, path)).size,
    })),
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
  const tarball = candidateTarball(root);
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
  writeFileSync(
    join(console, "CONSOLE-ARTIFACT.json"),
    `${JSON.stringify(consoleManifest(sourceRepositoryFixture.identity, console), null, 2)}\n`,
  );
  return {
    candidate,
    console,
    source: sourceRepositoryFixture.source,
    sourceIdentity: sourceRepositoryFixture.identity,
    tarball,
  };
}

function updateCandidateSource(values: ReturnType<typeof fixture>): void {
  const identity = JSON.parse(
    readFileSync(join(values.candidate, "RELEASE-CANDIDATE.json"), "utf8"),
  ) as Record<string, unknown>;
  const current = sourceIdentity(values.source);
  identity["source"] = current;
  writeFileSync(
    join(values.candidate, "RELEASE-CANDIDATE.json"),
    `${JSON.stringify(identity)}\n`,
  );
  const consoleArtifact = JSON.parse(
    readFileSync(join(values.console, "CONSOLE-ARTIFACT.json"), "utf8"),
  ) as Record<string, unknown>;
  consoleArtifact["source"] = current;
  writeFileSync(
    join(values.console, "CONSOLE-ARTIFACT.json"),
    `${JSON.stringify(consoleArtifact, null, 2)}\n`,
  );
  values.sourceIdentity = current;
}

function consoleBuildFixture(root: string): {buildMarker: string; dist: string; source: string} {
  const source = join(root, "source");
  const console = join(source, "apps", "console");
  const buildMarker = join(root, "console-build-started");
  mkdirSync(console, {recursive: true});
  writeFileSync(
    join(source, "package.json"),
    `${JSON.stringify({
      name: "console-build-fixture",
      version: "0.0.0",
      private: true,
      packageManager: "npm@11.19.0",
      workspaces: ["apps/*"],
    }, null, 2)}\n`,
  );
  writeFileSync(
    join(console, "package.json"),
    `${JSON.stringify({
      name: "@agent-commons/console",
      version: "0.5.0-alpha.0",
      private: true,
      scripts: {build: "node build.mjs"},
    }, null, 2)}\n`,
  );
  writeFileSync(
    join(console, "build.mjs"),
    [
      'import {mkdirSync, writeFileSync} from "node:fs";',
      `writeFileSync(${JSON.stringify(buildMarker)}, "started\\n");`,
      "await new Promise((resolve) => setTimeout(resolve, 350));",
      'mkdirSync(new URL("dist", import.meta.url), {recursive: true});',
      'writeFileSync(new URL("dist/index.html", import.meta.url), "<!doctype html><title>exact fixture</title>\\n");',
    ].join("\n"),
  );
  writeFileSync(
    join(source, "package-lock.json"),
    `${JSON.stringify({
      name: "console-build-fixture",
      version: "0.0.0",
      lockfileVersion: 3,
      requires: true,
      packages: {
        "": {
          name: "console-build-fixture",
          version: "0.0.0",
          workspaces: ["apps/*"],
        },
        "apps/console": {
          name: "@agent-commons/console",
          version: "0.5.0-alpha.0",
        },
        "node_modules/@agent-commons/console": {
          resolved: "apps/console",
          link: true,
        },
      },
    }, null, 2)}\n`,
  );
  writeFileSync(join(source, ".gitignore"), "dist/\nnode_modules/\n");
  git(source, "init", "--quiet");
  git(source, "config", "user.email", "fixture@example.invalid");
  git(source, "config", "user.name", "Fixture User");
  git(source, "add", ".");
  git(source, "commit", "--quiet", "-m", "reproducible Console fixture");
  const build = spawnSync(process.execPath, [join(console, "build.mjs")], {
    cwd: source,
    encoding: "utf8",
  });
  if (build.status !== 0) throw new Error(String(build.stderr));
  return {buildMarker, dist: join(console, "dist"), source};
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
  function preflightFixture(root: string): {
    buildContext: string;
    consoleToken: string;
    envFile: string;
    relayToken: string;
  } {
    const buildContext = join(root, "prepared");
    for (const path of [
      "artifact-manifest.json",
      "agent-commons.tgz",
      "relay.Dockerfile",
      "console.Dockerfile",
      "console-dist/index.html",
    ]) {
      const destination = join(buildContext, path);
      mkdirSync(resolve(destination, ".."), {recursive: true});
      writeFileSync(destination, `${path}\n`);
    }
    const relayToken = join(root, "relay-token");
    const consoleToken = join(root, "console-token");
    writeFileSync(relayToken, "relay-token-value\n", {mode: 0o600});
    writeFileSync(consoleToken, "console-token-value\n", {mode: 0o600});
    const envFile = join(root, "commons-self-hosting.env");
    writeFileSync(envFile, [
      `COMMONS_BUILD_CONTEXT=${buildContext}`,
      "COMMONS_RELAY_IMAGE=agent-commons-relay:0.5.0-alpha.0",
      "COMMONS_CONSOLE_IMAGE=agent-commons-console:0.5.0-alpha.0",
      `COMMONS_RELAY_TOKEN_FILE=${relayToken}`,
      `COMMONS_CONSOLE_TOKEN_FILE=${consoleToken}`,
      "COMMONS_CONSOLE_PORT=8080",
      "COMMONS_CONSOLE_PUBLIC_ORIGIN=http://127.0.0.1:8080",
      "COMMONS_WORKSPACE_ID=team-workspace",
      "COMMONS_WORKSPACE_NAME=Team Workspace",
      "COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS=86400",
      "",
    ].join("\n"), {mode: 0o600});
    return {buildContext, consoleToken, envFile, relayToken};
  }

  function runPreflight(envFile: string): ReturnType<typeof spawnSync> {
    return spawnSync(
      process.execPath,
      [resolve(repositoryRoot, "deploy/self-hosting/preflight.mjs"), "--env-file", envFile],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
  }

  it("accepts complete host configuration without exposing token contents", () => {
    const values = preflightFixture(temporaryDirectory());
    const result = runPreflight(values.envFile);
    expect(result.status, String(result.stderr)).toBe(0);
    expect(JSON.parse(String(result.stdout))).toEqual({
      ok: true,
      build_context: values.buildContext,
      environment_file: values.envFile,
    });
    expect(String(result.stdout)).not.toContain("relay-token-value");
    expect(String(result.stdout)).not.toContain("console-token-value");
  });

  it("fails closed for unsafe token permissions, links, identity reuse, and values", () => {
    const permissive = preflightFixture(temporaryDirectory());
    chmodSync(permissive.relayToken, 0o644);
    expect(runPreflight(permissive.envFile).status).toBe(1);
    expect(String(runPreflight(permissive.envFile).stderr)).toContain("mode 0600");

    const linked = preflightFixture(temporaryDirectory());
    rmSync(linked.consoleToken);
    symlinkSync(linked.relayToken, linked.consoleToken);
    const linkedResult = runPreflight(linked.envFile);
    expect(linkedResult.status).toBe(1);
    expect(String(linkedResult.stderr)).toContain("regular file");

    const sameIdentity = preflightFixture(temporaryDirectory());
    rmSync(sameIdentity.consoleToken);
    linkSync(sameIdentity.relayToken, sameIdentity.consoleToken);
    const identityResult = runPreflight(sameIdentity.envFile);
    expect(identityResult.status).toBe(1);
    expect(String(identityResult.stderr)).toContain("distinct file identities");

    const sameValue = preflightFixture(temporaryDirectory());
    writeFileSync(sameValue.consoleToken, "relay-token-value\n", {mode: 0o600});
    const valueResult = runPreflight(sameValue.envFile);
    expect(valueResult.status).toBe(1);
    expect(String(valueResult.stderr)).toContain("token values must differ");

    const empty = preflightFixture(temporaryDirectory());
    writeFileSync(empty.relayToken, " \n", {mode: 0o600});
    const emptyResult = runPreflight(empty.envFile);
    expect(emptyResult.status).toBe(1);
    expect(String(emptyResult.stderr)).toContain("must not be empty");
  });

  it("fails closed for unsafe or incomplete host configuration", () => {
    const unsafeEnvironment = preflightFixture(temporaryDirectory());
    chmodSync(unsafeEnvironment.envFile, 0o644);
    const unsafeEnvironmentResult = runPreflight(unsafeEnvironment.envFile);
    expect(unsafeEnvironmentResult.status).toBe(1);
    expect(String(unsafeEnvironmentResult.stderr)).toContain("mode 0600");

    const missing = preflightFixture(temporaryDirectory());
    const lines = readFileSync(missing.envFile, "utf8")
      .split("\n")
      .filter((line) => !line.startsWith("COMMONS_WORKSPACE_ID="));
    writeFileSync(missing.envFile, lines.join("\n"), {mode: 0o600});
    const missingResult = runPreflight(missing.envFile);
    expect(missingResult.status).toBe(1);
    expect(String(missingResult.stderr)).toContain("COMMONS_WORKSPACE_ID");

    const inlineSecret = preflightFixture(temporaryDirectory());
    writeFileSync(
      inlineSecret.envFile,
      `${readFileSync(inlineSecret.envFile, "utf8")}COMMONS_RELAY_TOKEN=secret\n`,
      {mode: 0o600},
    );
    const inlineResult = runPreflight(inlineSecret.envFile);
    expect(inlineResult.status).toBe(1);
    expect(String(inlineResult.stderr)).toContain("must not be stored");
    expect(String(inlineResult.stderr)).not.toContain("secret\n");
  });

  it("prepares an immutable image context from exact candidate and Console bytes", () => {
    const root = temporaryDirectory();
    const output = join(root, "prepared");
    const {result, values} = prepare(root, output);
    expect(result.status, String(result.stderr)).toBe(0);
    const payload = JSON.parse(String(result.stdout)) as Record<string, unknown>;
    expect(payload).toMatchObject({
      ok: true,
      output: join(realpathSync(dirname(output)), basename(output)),
      console_files: 2,
    });
    expect(readFileSync(join(output, "agent-commons.tgz"))).toEqual(values.tarball);
    expect(readFileSync(join(output, "SHA256SUMS"), "utf8")).toBe(
      `${sha256(values.tarball)}  agent-commons.tgz\n`,
    );
    const manifest = JSON.parse(
      readFileSync(join(output, "artifact-manifest.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      format: "agent-commons-self-hosting-context",
      version: 4,
      source: values.sourceIdentity,
      package: {
        original_filename: "agent-commons-0.5.0-alpha.0.tgz",
        context_filename: "agent-commons.tgz",
        identity_manifest: "RELEASE-CANDIDATE.json",
        sha256: sha256(values.tarball),
      },
      relay_install: {
        dependency_count: 3,
        package_json: "relay-package.json",
        package_lock: "relay-package-lock.json",
      },
      console: {
        artifact_manifest: "CONSOLE-ARTIFACT.json",
        package: "@agent-commons/console@0.5.0-alpha.0",
      },
      operator_files: expect.arrayContaining([
        expect.objectContaining({context_path: "compose.yaml"}),
        expect.objectContaining({context_path: "preflight.mjs"}),
        expect.objectContaining({context_path: "smoke.sh"}),
        expect.objectContaining({context_path: "tls-smoke-proxy.mjs"}),
        expect.objectContaining({context_path: ".env.example"}),
        expect.objectContaining({context_path: "README.md"}),
      ]),
    });
    const relayLock = JSON.parse(
      readFileSync(join(output, "relay-package-lock.json"), "utf8"),
    ) as {packages: Record<string, unknown>};
    expect(Object.keys(relayLock.packages)).toEqual([
      "",
      "node_modules/agent-commons",
      "node_modules/fixture-a",
      "node_modules/fixture-b",
      "node_modules/fixture-optional",
    ]);
    expect(relayLock.packages).not.toHaveProperty("node_modules/unrelated-dev-tool");
    for (const required of [
      "RELEASE-CANDIDATE.json",
      "CONSOLE-ARTIFACT.json",
      "artifact-manifest.json",
      "relay.Dockerfile",
      "relay-entrypoint.sh",
      "relay-package.json",
      "relay-package-lock.json",
      "verify-build-context.mjs",
      "sqlite-maintenance.mjs",
      "console.Dockerfile",
      "console-server.mjs",
      "console-dist/index.html",
      "compose.yaml",
      "preflight.mjs",
      "smoke.sh",
      "tls-smoke-proxy.mjs",
      ".env.example",
      "README.md",
    ]) {
      expect(readFileSync(join(output, required)).length).toBeGreaterThan(0);
    }
    for (const mode of ["relay", "console"]) {
      const verified = spawnSync(
        process.execPath,
        [
          join(output, "verify-build-context.mjs"),
          mode,
          values.sourceIdentity.commit,
          packageManifest.version,
          "https://github.com/t54-labs/commons-ts",
        ],
        {cwd: output, encoding: "utf8"},
      );
      expect(verified.status, String(verified.stderr)).toBe(0);
    }
    const kitVerification = spawnSync(
      process.execPath,
      [join(output, "verify-build-context.mjs"), "kit"],
      {cwd: output, encoding: "utf8"},
    );
    expect(kitVerification.status, String(kitVerification.stderr)).toBe(0);
    expect(readFileSync(join(output, "relay.Dockerfile"), "utf8")).toContain(
      `ARG COMMONS_SOURCE_REVISION=\"${values.sourceIdentity.commit}\"`,
    );
    expect(readFileSync(join(output, "console.Dockerfile"), "utf8")).toContain(
      'org.opencontainers.image.version="${COMMONS_PACKAGE_VERSION}"',
    );
    expect(statSync(join(output, "preflight.mjs")).mode & 0o111).not.toBe(0);
    expect(statSync(join(output, "smoke.sh")).mode & 0o111).not.toBe(0);
    expect(statSync(join(output, "tls-smoke-proxy.mjs")).mode & 0o111).not.toBe(0);
    const consoleDockerfile = readFileSync(join(output, "console.Dockerfile"), "utf8");
    expect(consoleDockerfile).toContain("COPY console-dist/ /srv/console/");
    expect(consoleDockerfile).toContain(
      "COPY RELEASE-CANDIDATE.json CONSOLE-ARTIFACT.json artifact-manifest.json /srv/",
    );
    expect(consoleDockerfile).toContain("node verify-build-context.mjs console");
  });

  it("prepares a Console artifact only after an isolated reproducible rebuild", () => {
    const root = temporaryDirectory();
    const values = consoleBuildFixture(root);
    const output = join(root, "prepared-console");
    const success = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--prepare-console",
        "--console-dist",
        values.dist,
        "--output-dir",
        output,
        "--source-root",
        values.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8", env: process.env, timeout: 30_000},
    );
    expect(success.status, String(success.stderr)).toBe(0);
    const manifest = JSON.parse(
      readFileSync(join(output, "CONSOLE-ARTIFACT.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(manifest).toMatchObject({
      schema_version: 1,
      artifact: "agent-commons-console",
      package: "@agent-commons/console@0.5.0-alpha.0",
      source: sourceIdentity(values.source),
    });

    writeFileSync(join(values.dist, "index.html"), "tampered after build\n");
    const mismatch = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--prepare-console",
        "--console-dist",
        values.dist,
        "--output-dir",
        join(root, "mismatch"),
        "--source-root",
        values.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8", env: process.env, timeout: 30_000},
    );
    expect(mismatch.status).toBe(1);
    expect(String(mismatch.stderr)).toContain("differs from the reproducible source build");
  });

  it("rejects forged Console provenance and detects context tampering", () => {
    const forgedRoot = temporaryDirectory();
    const forged = fixture(forgedRoot);
    const manifestPath = join(forged.console, "CONSOLE-ARTIFACT.json");
    const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
    const forgedSource = manifest["source"] as Record<string, unknown>;
    forgedSource["commit"] = "f".repeat(40);
    writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    const rejected = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        forged.candidate,
        "--console-dist",
        forged.console,
        "--output-dir",
        join(forgedRoot, "forged-output"),
        "--source-root",
        forged.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(rejected.status).toBe(1);
    expect(String(rejected.stderr)).toContain("does not match the selected source and bytes");

    const tamperedRoot = temporaryDirectory();
    const output = join(tamperedRoot, "output");
    const prepared = prepare(tamperedRoot, output);
    expect(prepared.result.status, String(prepared.result.stderr)).toBe(0);
    writeFileSync(join(output, "console-dist", "index.html"), "changed\n");
    const verification = spawnSync(
      process.execPath,
      [
        join(output, "verify-build-context.mjs"),
        "console",
        prepared.values.sourceIdentity.commit,
        packageManifest.version,
        "https://github.com/t54-labs/commons-ts",
      ],
      {cwd: output, encoding: "utf8"},
    );
    expect(verification.status).toBe(1);
    expect(String(verification.stderr)).toContain("manifest file digest differs");

    const relayRoot = temporaryDirectory();
    const relayOutput = join(relayRoot, "output");
    const relayPrepared = prepare(relayRoot, relayOutput);
    expect(relayPrepared.result.status, String(relayPrepared.result.stderr)).toBe(0);
    writeFileSync(join(relayOutput, "relay-package-lock.json"), "{}\n");
    const relayVerification = spawnSync(
      process.execPath,
      [
        join(relayOutput, "verify-build-context.mjs"),
        "relay",
        relayPrepared.values.sourceIdentity.commit,
        packageManifest.version,
        "https://github.com/t54-labs/commons-ts",
      ],
      {cwd: relayOutput, encoding: "utf8"},
    );
    expect(relayVerification.status).toBe(1);
    expect(String(relayVerification.stderr)).toContain("manifest file digest differs");

    const operatorRoot = temporaryDirectory();
    const operatorOutput = join(operatorRoot, "output");
    const operatorPrepared = prepare(operatorRoot, operatorOutput);
    expect(operatorPrepared.result.status, String(operatorPrepared.result.stderr)).toBe(0);
    writeFileSync(join(operatorOutput, "compose.yaml"), "services: {}\n");
    const operatorVerification = spawnSync(
      process.execPath,
      [
        join(operatorOutput, "verify-build-context.mjs"),
        "kit",
      ],
      {cwd: operatorOutput, encoding: "utf8"},
    );
    expect(operatorVerification.status).toBe(1);
    expect(String(operatorVerification.stderr)).toContain("manifest file digest differs");
  });

  it("rejects incomplete, scripted, or off-registry Relay dependency closures", () => {
    const cases = [
      {
        expected: "is missing fixture-a",
        mutate(lock: MutablePackageLock) {
          delete lock.packages["node_modules/fixture-a"];
        },
      },
      {
        expected: "requires an uncontrolled install script",
        mutate(lock: MutablePackageLock) {
          const dependency = lock.packages["node_modules/fixture-a"];
          if (!dependency) throw new Error("fixture dependency is missing");
          dependency["hasInstallScript"] = true;
        },
      },
      {
        expected: "uses an unapproved registry URL",
        mutate(lock: MutablePackageLock) {
          const dependency = lock.packages["node_modules/fixture-a"];
          if (!dependency) throw new Error("fixture dependency is missing");
          dependency["resolved"] =
            "https://packages.example.invalid/fixture-a-1.0.0.tgz";
        },
      },
    ];
    for (const [index, selected] of cases.entries()) {
      const root = temporaryDirectory();
      const values = fixture(join(root, String(index)));
      const lockPath = join(values.source, "package-lock.json");
      const lock = JSON.parse(readFileSync(lockPath, "utf8")) as MutablePackageLock;
      selected.mutate(lock);
      writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
      git(values.source, "add", "package-lock.json");
      git(values.source, "commit", "--quiet", "-m", "mutate dependency closure");
      updateCandidateSource(values);
      const result = spawnSync(
        process.execPath,
        [
          resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
          "--candidate-dir",
          values.candidate,
          "--console-dist",
          values.console,
          "--output-dir",
          join(root, "output"),
          "--source-root",
          values.source,
        ],
        {cwd: repositoryRoot, encoding: "utf8"},
      );
      expect(result.status).toBe(1);
      expect(String(result.stderr)).toContain(selected.expected);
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

  it("rejects output parents that resolve through symlinks into the repository", () => {
    const root = temporaryDirectory();
    const values = fixture(root);
    const alias = join(root, "source-alias");
    symlinkSync(values.source, alias, "dir");
    const escapedOutput = join(alias, ".git", "escaped-output");
    const escaped = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        values.candidate,
        "--console-dist",
        values.console,
        "--output-dir",
        escapedOutput,
        "--source-root",
        values.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(escaped.status).toBe(1);
    expect(String(escaped.stderr)).toContain("must remain outside the source repository");
    expect(existsSync(join(values.source, ".git", "escaped-output"))).toBe(false);

    const missingParent = spawnSync(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--candidate-dir",
        values.candidate,
        "--console-dist",
        values.console,
        "--output-dir",
        join(root, "missing", "output"),
        "--source-root",
        values.source,
      ],
      {cwd: repositoryRoot, encoding: "utf8"},
    );
    expect(missingParent.status).toBe(1);
    expect(String(missingParent.stderr)).toContain(
      "output parent must already exist as a real directory",
    );
  });

  it("detects replacement of the opened output parent before publication", async () => {
    const root = temporaryDirectory();
    const values = consoleBuildFixture(root);
    const parent = join(root, "output-parent");
    const movedParent = join(root, "output-parent-original");
    mkdirSync(parent);
    rmSync(values.buildMarker, {force: true});
    const child = spawn(
      process.execPath,
      [
        resolve(repositoryRoot, "deploy/self-hosting/prepare-context.mjs"),
        "--prepare-console",
        "--console-dist",
        values.dist,
        "--output-dir",
        join(parent, "artifact"),
        "--source-root",
        values.source,
      ],
      {cwd: repositoryRoot, env: process.env, stdio: ["ignore", "pipe", "pipe"]},
    );
    const markerDeadline = Date.now() + 10_000;
    while (!existsSync(values.buildMarker) && Date.now() < markerDeadline) {
      await new Promise((resolveWait) => setTimeout(resolveWait, 20));
    }
    expect(existsSync(values.buildMarker)).toBe(true);
    renameSync(parent, movedParent);
    mkdirSync(parent);
    const result = await processResult(child);
    expect(result.code).toBe(1);
    expect(result.stderr).toContain("output parent changed during preparation");
    expect(existsSync(join(parent, "artifact"))).toBe(false);
    expect(existsSync(join(movedParent, "artifact"))).toBe(false);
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
    expect(compose).toContain("127.0.0.1:${COMMONS_CONSOLE_PORT:?");
    const relayService = compose.split("\n  console:")[0] ?? "";
    expect(relayService).not.toMatch(/^\s+ports:/mu);
    expect(compose.match(/user: "1000:1000"/gu)).toHaveLength(4);
    expect(compose.match(/stop_grace_period: 30s/gu)).toHaveLength(2);
    expect(compose.match(/network_mode: none/gu)).toHaveLength(2);
    expect(compose).toContain("commons_private:\n    internal: true");
    expect(compose).toContain("commons_edge:");
    expect(compose).toContain("command: [backup]");
    expect(compose).toContain("command: [restore]");
    expect(compose).not.toContain("COMMONS_RELAY_IMAGE:-");
    expect(compose).not.toContain("COMMONS_CONSOLE_IMAGE:-");
    expect(compose).not.toContain("COMMONS_CONSOLE_PORT:-");
    expect(compose).not.toContain("COMMONS_WORKSPACE_ID:-");
    expect(compose).not.toContain("COMMONS_WORKSPACE_NAME:-");
    expect(compose).not.toContain("COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS:-");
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

  it("documents the provenance-bound two-stage Console preparation", () => {
    const guide = readFileSync(
      resolve(repositoryRoot, "docs/deployment/self-hosting.md"),
      "utf8",
    );
    const prepareConsole = guide.indexOf("--prepare-console");
    const assembleContext = guide.indexOf('--console-dist "$CONSOLE_ARTIFACT_DIRECTORY"');
    expect(prepareConsole).toBeGreaterThan(-1);
    expect(assembleContext).toBeGreaterThan(prepareConsole);
    expect(guide).not.toContain("--candidate-dir \"$RC_DIRECTORY\" \\\n  --console-dist apps/console/dist");
  });

  it("backs the TLS proxy claim with a secure authenticated Console session", () => {
    const smoke = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/smoke.sh"),
      "utf8",
    );
    const proxy = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/tls-smoke-proxy.mjs"),
      "utf8",
    );
    const compose = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/compose.yaml"),
      "utf8",
    );
    const publicOrigin = smoke.indexOf(
      'export COMMONS_CONSOLE_PUBLIC_ORIGIN="https://127.0.0.1:${COMMONS_TLS_PROXY_PORT}"',
    );
    const composeStart = smoke.indexOf("compose up --detach relay console");
    const login = smoke.indexOf('path: "/v1/console/session"');
    const authenticatedOverview = smoke.indexOf('path: "/v1/console/overview"');
    const evidenceClaim = smoke.indexOf("tls_proxy: true");

    expect(publicOrigin).toBeGreaterThan(-1);
    expect(composeStart).toBeGreaterThan(publicOrigin);
    expect(compose).toContain(
      "COMMONS_CONSOLE_PUBLIC_ORIGIN: ${COMMONS_CONSOLE_PUBLIC_ORIGIN:-}",
    );
    expect(login).toBeGreaterThan(composeStart);
    expect(authenticatedOverview).toBeGreaterThan(login);
    expect(evidenceClaim).toBeGreaterThan(authenticatedOverview);

    const tlsSessionStart = smoke.indexOf(
      'CONSOLE_TOKEN_FILE="$COMMONS_CONSOLE_TOKEN_FILE" TLS_PROXY_PORT=',
    );
    const tlsSessionEnd = smoke.indexOf(
      '\nRELAY_TOKEN_FILE="$COMMONS_RELAY_TOKEN_FILE"',
      tlsSessionStart,
    );
    expect(tlsSessionStart).toBeGreaterThan(-1);
    expect(tlsSessionEnd).toBeGreaterThan(tlsSessionStart);
    const tlsSessionProof = smoke.slice(tlsSessionStart, tlsSessionEnd);
    expect(tlsSessionProof).toContain('const https = require("node:https")');
    expect(tlsSessionProof).toContain("rejectUnauthorized: false");
    expect(tlsSessionProof).not.toContain("http://");
    expect(tlsSessionProof).toContain('attributes.get("path") !== "/"');
    expect(tlsSessionProof).toContain('attributes.has("httponly")');
    expect(tlsSessionProof).toContain('attributes.has("secure")');
    expect(tlsSessionProof).toContain(
      'attributes.get("samesite")?.toLowerCase() !== "strict"',
    );
    expect(tlsSessionProof).toContain("headers: {Cookie: cookie}");
    expect(tlsSessionProof).toContain(
      'payload.workspace?.id !== process.env.COMMONS_WORKSPACE_ID',
    );

    const sanitizeForwardedHeaders = proxy.indexOf('normalized.startsWith("x-forwarded-")');
    const assertHttpsForwarding = proxy.indexOf('headers["x-forwarded-proto"] = "https"');
    expect(sanitizeForwardedHeaders).toBeGreaterThan(-1);
    expect(assertHttpsForwarding).toBeGreaterThan(sanitizeForwardedHeaders);
    expect(proxy).toContain('headers["x-forwarded-port"] = String(listenPort)');
  });

  it("proves restore with state written on both sides of the backup boundary", () => {
    const smoke = readFileSync(
      resolve(repositoryRoot, "deploy/self-hosting/smoke.sh"),
      "utf8",
    );
    expect(smoke).toContain("before-backup-marker");
    expect(smoke).toContain("after-backup-marker");
    expect(smoke).toContain('export COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS="86400"');
    expect(smoke).toContain("pre-backup message was not restored");
    expect(smoke).toContain("post-backup message survived restore");
    expect(smoke).toContain('afterBody.error_code !== "message_not_found"');
    expect(smoke).toContain("openssl req -x509");
    expect(smoke).toContain("/proc/1/task/1/children");
    expect(smoke).toContain("{{.RestartCount}}");
    expect(smoke).toContain('COMMONS_SMOKE_CRASH_RESTART_COUNT="$(docker inspect');
    expect(smoke).toContain("[[ \"$COMMONS_SMOKE_CRASH_RESTART_COUNT\" -ge 1 ]]");
    expect(smoke).toContain("after-crash-recovery-marker");
    expect(smoke).toContain("post-crash message was not restored");
    expect(smoke).toContain("relay_crash_restart_count");
    expect(smoke).toContain("pre_backup_state_restored: true");
    expect(smoke).toContain("post_backup_state_removed: true");
    expect(smoke).toContain('COMPOSE_FILE="$SELF_HOSTING_DIRECTORY/compose.yaml"');
    expect(smoke).toContain('CONTEXT_ARGUMENT="${1:-$SELF_HOSTING_DIRECTORY}"');
  });
});
