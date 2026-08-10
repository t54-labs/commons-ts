import {createHash} from "node:crypto";
import {spawnSync} from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";

const repositoryRoot = resolve(fileURLToPath(new URL("../../..", import.meta.url)));
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-container-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function run(
  command: string,
  args: readonly string[],
  environment: NodeJS.ProcessEnv = {},
): ReturnType<typeof spawnSync> {
  return spawnSync(command, args, {
    cwd: repositoryRoot,
    encoding: "utf8",
    env: {...process.env, ...environment},
    timeout: 10_000,
  });
}

function fakeStoragePackage(root: string): string {
  const packageRoot = join(root, "agent-commons");
  const configDirectory = join(packageRoot, "dist", "config");
  const storageDirectory = join(packageRoot, "dist", "storage");
  mkdirSync(configDirectory, {recursive: true});
  mkdirSync(storageDirectory, {recursive: true});
  writeFileSync(join(packageRoot, "package.json"), '{"type":"module"}\n');
  writeFileSync(
    join(configDirectory, "index.js"),
    [
      "export function createCommonsPaths(environment) {",
      "  return {home: environment.COMMONS_HOME, relayDatabase: environment.COMMONS_RELAY_DB};",
      "}",
    ].join("\n"),
  );
  writeFileSync(
    join(storageDirectory, "index.js"),
    [
      'import {mkdirSync, writeFileSync} from "node:fs";',
      'import {dirname} from "node:path";',
      "const verifiedAt = '2026-08-10T00:00:00Z';",
      "export function openRelayStore({databasePath}) {",
      "  return {",
      "    async backup(destination) {",
      "      mkdirSync(`${destination}.generations`, {recursive: true});",
      "      writeFileSync(destination, JSON.stringify({format: 'agent-commons-sqlite-backup', version: 1}));",
      "      return {source: databasePath, destination, generation: `${destination}.generations/generation-fixture.sqlite3`, database_sha256: 'a'.repeat(64), size_bytes: 1, integrity_check: 'ok'};",
      "    },",
      "    operationalStatus() {",
      "      return {backup: {state: 'current', last_success_at: verifiedAt, age_seconds: 0, max_age_seconds: 86400}};",
      "    },",
      "    close() {},",
      "  };",
      "}",
      "export async function restoreSqliteBackup(source, destination) {",
      "  mkdirSync(dirname(destination), {recursive: true});",
      "  writeFileSync(destination, 'restored');",
      "  return {source, generation: `${source}.generations/generation-fixture.sqlite3`, destination, integrity_check: 'ok'};",
      "}",
    ].join("\n"),
  );
  return packageRoot;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {recursive: true, force: true});
  }
});

describe("Relay container runtime artifacts", () => {
  it("uses the exact tarball, a non-root user, /data, readiness, and SIGTERM", () => {
    const dockerfile = readFileSync(
      resolve(repositoryRoot, "deploy/container/Dockerfile"),
      "utf8",
    );

    expect(dockerfile).toContain("COPY agent-commons.tgz relay-package.json relay-package-lock.json /opt/commons/context/");
    expect(dockerfile).toContain("COPY RELEASE-CANDIDATE.json CONSOLE-ARTIFACT.json artifact-manifest.json");
    expect(dockerfile).toContain("node verify-build-context.mjs relay");
    expect(dockerfile).toContain("npm ci --omit=dev --ignore-scripts --no-audit --no-fund");
    expect(dockerfile).not.toContain("npm install --global");
    expect(dockerfile).toContain(
      "ENV COMMONS_PACKAGE_ROOT=/opt/commons/install/node_modules/agent-commons",
    );
    expect(dockerfile).toContain("org.opencontainers.image.revision");
    expect(dockerfile).toContain("org.opencontainers.image.version");
    expect(dockerfile).not.toMatch(/npm\s+pack/u);
    expect(dockerfile).toContain("USER node");
    expect(dockerfile).toContain('VOLUME ["/data"]');
    expect(dockerfile).toContain("STOPSIGNAL SIGTERM");
    expect(dockerfile).toContain("http://127.0.0.1:8766/ready");
    expect(dockerfile).toContain('ENTRYPOINT ["commons-relay-entrypoint"]');
  });

  it("benchmarks the provenance-bound self-hosting image context", () => {
    const runner = readFileSync(
      resolve(repositoryRoot, "packages/agent-commons/src/testing/performance-benchmark-runner.ts"),
      "utf8",
    );
    expect(runner).toContain('"deploy", "self-hosting", "prepare-context.mjs"');
    expect(runner).toContain('"--prepare-console"');
    expect(runner).toContain('"relay.Dockerfile"');
    expect(runner).toContain('"--entrypoint",\n    "commons"');
    expect(runner).not.toContain(
      'copyFileSync(join(repositoryRoot, "deploy", "container", "Dockerfile")',
    );
  });

  it("loads distinct Relay and Console secrets without exposing them", () => {
    const root = temporaryDirectory();
    const bin = join(root, "bin");
    mkdirSync(bin);
    const invocation = join(root, "invocation.txt");
    const fakeCommons = join(bin, "commons");
    writeFileSync(fakeCommons, `#!/bin/sh\nprintf '%s\\n' \"$*\" > \"$INVOCATION\"\n`);
    chmodSync(fakeCommons, 0o755);
    const relaySecret = join(root, "relay-token");
    const consoleSecret = join(root, "console-token");
    writeFileSync(relaySecret, "relay-private-value\n", {mode: 0o600});
    writeFileSync(consoleSecret, "console-private-value\n", {mode: 0o600});

    const entrypoint = resolve(repositoryRoot, "deploy/container/relay-entrypoint.sh");
    const success = run("/bin/sh", [entrypoint, "relay", "serve"], {
      COMMONS_RELAY_TOKEN_FILE: relaySecret,
      COMMONS_CONSOLE_TOKEN_FILE: consoleSecret,
      INVOCATION: invocation,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    });
    expect(success.status).toBe(0);
    expect(success.stdout).not.toContain("private-value");
    expect(success.stderr).not.toContain("private-value");
    expect(readFileSync(invocation, "utf8")).toBe("relay serve\n");

    const same = run("/bin/sh", [entrypoint, "relay", "serve"], {
      COMMONS_RELAY_TOKEN_FILE: relaySecret,
      COMMONS_CONSOLE_TOKEN_FILE: relaySecret,
      PATH: `${bin}:${process.env["PATH"] ?? ""}`,
    });
    expect(same.status).toBe(64);
    expect(same.stderr).toContain("Relay and Console tokens must be different");
    expect(same.stderr).not.toContain("relay-private-value");
  });

  it("runs generation-manifest backup and restore through the installed package API", () => {
    const root = temporaryDirectory();
    const packageRoot = fakeStoragePackage(root);
    const home = join(root, "data");
    const database = join(home, "relay", "relay.db");
    const manifest = join(home, "backups", "relay.db");
    mkdirSync(resolve(database, ".."), {recursive: true});
    writeFileSync(database, "database");
    const maintenance = resolve(repositoryRoot, "deploy/container/sqlite-maintenance.mjs");
    const environment = {
      COMMONS_HOME: home,
      COMMONS_PACKAGE_ROOT: packageRoot,
      COMMONS_RELAY_DB: database,
      COMMONS_BACKUP_MANIFEST: manifest,
    };

    const backup = run(process.execPath, [maintenance, "backup"], environment);
    expect(backup.status).toBe(0);
    expect(JSON.parse(String(backup.stdout))).toMatchObject({
      ok: true,
      operation: "backup",
      source: database,
      destination: manifest,
      integrity_check: "ok",
      backup_status: {
        state: "current",
        last_success_at: "2026-08-10T00:00:00Z",
      },
    });
    expect(JSON.parse(readFileSync(manifest, "utf8"))).toMatchObject({
      format: "agent-commons-sqlite-backup",
      version: 1,
    });

    const restore = run(process.execPath, [maintenance, "restore"], environment);
    expect(restore.status).toBe(0);
    expect(JSON.parse(String(restore.stdout))).toMatchObject({
      ok: true,
      operation: "restore",
      source: manifest,
      destination: database,
      integrity_check: "ok",
    });
    expect(readFileSync(database, "utf8")).toBe("restored");
  });

  it("never writes token material into maintenance output", () => {
    const digest = createHash("sha256").update("token-fixture").digest("hex");
    const maintenance = readFileSync(
      resolve(repositoryRoot, "deploy/container/sqlite-maintenance.mjs"),
      "utf8",
    );
    expect(maintenance).not.toContain("COMMONS_RELAY_TOKEN");
    expect(maintenance).not.toContain("COMMONS_CONSOLE_TOKEN");
    expect(maintenance).not.toContain(digest);
  });
});
