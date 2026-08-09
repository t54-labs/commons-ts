import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {spawnSync} from "node:child_process";
import {afterEach, describe, expect, it} from "vitest";
import {
  canonicalRootScripts,
  legacyCommandMigrations,
  scanEntrypoints,
} from "../src/check-entrypoints.ts";

const temporaryDirectories: string[] = [];

function write(path: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, content, {encoding: "utf8", mode});
}

function repository(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-entrypoints-"));
  temporaryDirectories.push(root);
  const initialized = spawnSync("git", ["init", "--quiet"], {cwd: root, encoding: "utf8"});
  if (initialized.status !== 0) throw new Error(initialized.stderr);
  write(
    join(root, "package.json"),
    `${JSON.stringify({scripts: canonicalRootScripts}, null, 2)}\n`,
  );
  write(
    join(root, "docs", "development", "commands.md"),
    `${legacyCommandMigrations.map(({legacy, replacement}) => `| \`${legacy}\` | \`${replacement}\` |`).join("\n")}\n`,
  );
  return root;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("TypeScript repository entrypoint contract", () => {
  it("accepts the canonical npm command surface", () => {
    expect(scanEntrypoints(repository())).toEqual([]);
  });

  it("rejects Makefiles, Python source, shebangs, and direct legacy runtimes", () => {
    const root = repository();
    write(join(root, "Makefile"), "test:\n\tpython3 -m pytest\n");
    write(join(root, "tools", "legacy.py"), "print('legacy')\n");
    write(join(root, "bin", "legacy-runner"), "#!/usr/bin/env python3\n", 0o755);
    write(
      join(root, ".github", "workflows", "ci.yml"),
      "steps:\n  - run: echo preparing && /usr/bin/python3 -m pytest\n",
    );
    write(join(root, "scripts", "setup.sh"), "#!/usr/bin/env bash\npip install fixture\n", 0o755);
    write(join(root, "Dockerfile.fixture"), "FROM scratch\nRUN make test\n");
    write(
      join(root, "packages", "fixture", "package.json"),
      `${JSON.stringify({scripts: {test: "env MODE=test python3 fixture.py", build: "make build", setup: "pip install fixture"}}, null, 2)}\n`,
    );

    expect(scanEntrypoints(root)).toEqual(
      expect.arrayContaining([
        {path: "Makefile", rule: "legacy-build-file"},
        {path: "tools/legacy.py", rule: "python-source"},
        {path: "bin/legacy-runner", rule: "python-shebang"},
        {path: ".github/workflows/ci.yml#L2", rule: "direct-legacy-runtime"},
        {path: "scripts/setup.sh#L2", rule: "direct-legacy-runtime"},
        {path: "Dockerfile.fixture#L2", rule: "direct-legacy-runtime"},
        {path: "packages/fixture/package.json#scripts.build", rule: "direct-legacy-runtime"},
        {path: "packages/fixture/package.json#scripts.setup", rule: "direct-legacy-runtime"},
        {path: "packages/fixture/package.json#scripts.test", rule: "direct-legacy-runtime"},
      ]),
    );
  });

  it("reports canonical script and migration-document drift", () => {
    const root = repository();
    const scripts: Record<string, string> = {...canonicalRootScripts};
    delete scripts["test:core"];
    scripts["demo"] = "node demo.js";
    write(join(root, "package.json"), `${JSON.stringify({scripts}, null, 2)}\n`);
    write(join(root, "docs", "development", "commands.md"), "# Incomplete\n");

    const findings = scanEntrypoints(root);
    expect(findings).toContainEqual({
      path: "package.json#scripts.demo",
      rule: "root-script-drift",
    });
    expect(findings).toContainEqual({
      path: "package.json#scripts.test:core",
      rule: "root-script-missing",
    });
    expect(findings).toContainEqual({
      path: "docs/development/commands.md#make install",
      rule: "command-document-drift",
    });
  });
});
