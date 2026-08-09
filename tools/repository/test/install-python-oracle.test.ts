import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
import {create as createTar} from "tar";
import {afterEach, describe, expect, it} from "vitest";
import {sha256File} from "../src/check-release.ts";
import {
  digestPythonPackage,
  installPythonOracle,
  type PythonOracleInstallOptions,
} from "../src/install-python-oracle.ts";

const temporaryDirectories: string[] = [];
const packageFiles = {
  "__init__.py": "__version__ = '0.4.0'\n",
  "skill_template/__init__.py": "\n",
};

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-oracle-installer-"));
  temporaryDirectories.push(root);
  return root;
}

function write(path: string, content: string, mode = 0o644): void {
  mkdirSync(dirname(path), {recursive: true});
  writeFileSync(path, content, {encoding: "utf8", mode});
}

function fakePython(path: string): void {
  const source = `#!/usr/bin/env node
import {chmodSync, copyFileSync, mkdirSync, writeFileSync} from "node:fs";
import {dirname, join} from "node:path";
const args = process.argv.slice(2);
if (args[0] === "--version") {
  process.stdout.write("Python 3.11.99\\n");
  process.exit(0);
}
if (args[0] === "-m" && args[1] === "venv") {
  const target = args[2];
  const bin = join(target, "bin");
  mkdirSync(bin, {recursive: true});
  copyFileSync(process.argv[1], join(bin, "python"));
  chmodSync(join(bin, "python"), 0o755);
  writeFileSync(
    join(bin, "commons"),
    '#!/usr/bin/env node\\nprocess.stdout.write(JSON.stringify({version: "0.4.0"}) + "\\\\n");\\n',
    {mode: 0o755},
  );
  const packageRoot = join(target, "lib", "python3.11", "site-packages", "commons");
  const files = ${JSON.stringify(packageFiles)};
  for (const [relative, content] of Object.entries(files)) {
    const destination = join(packageRoot, relative);
    mkdirSync(dirname(destination), {recursive: true});
    writeFileSync(destination, content);
  }
  process.exit(0);
}
if (args[0] === "-m" && args[1] === "pip" && args[2] === "install") process.exit(0);
process.exit(97);
`;
  write(path, source, 0o755);
}

function fixture(): PythonOracleInstallOptions & {githubEnvironment: string} {
  const root = temporaryRoot();
  const repository = join(root, "repository");
  const archive = join(repository, "compatibility", "oracle.tar.gz");
  const archivePackage = join(root, "archive-staging", "commons-python-oracle");
  const expectedPackage = join(root, "expected-package");
  const python = join(root, "fake-python.mjs");
  const githubEnvironment = join(root, "github-env");
  mkdirSync(repository);
  for (const [relative, content] of Object.entries(packageFiles)) {
    write(join(expectedPackage, relative), content);
  }
  for (const [relative, content] of Object.entries(packageFiles)) {
    write(join(archivePackage, "commons", relative), content);
  }
  write(join(archivePackage, "pyproject.toml"), "[project]\nname='agent-commons'\n");
  mkdirSync(dirname(archive), {recursive: true});
  createTar(
    {
      cwd: join(root, "archive-staging"),
      file: archive,
      gzip: true,
      portable: true,
      sync: true,
    },
    ["commons-python-oracle"],
  );
  write(githubEnvironment, "", 0o600);
  fakePython(python);
  return {
    archive,
    expectedArchiveSha256: sha256File(archive),
    expectedPackageSha256: digestPythonPackage(expectedPackage).sha256,
    expectedVersion: "0.4.0",
    githubEnvironment,
    python,
    repositoryRoot: repository,
    target: join(root, "installed-oracle"),
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("TypeScript frozen Python oracle bootstrap", () => {
  it("installs, verifies, and exports one exact oracle", () => {
    const options = fixture();
    const result = installPythonOracle(options);
    expect(result).toMatchObject({
      archive_sha256: options.expectedArchiveSha256,
      package_file_count: 2,
      package_sha256: options.expectedPackageSha256,
      python_version: "Python 3.11.99",
      version: "0.4.0",
    });
    expect(result.cli).toBe(join(result.target, "bin", "commons"));
    expect(result.interpreter).toBe(join(result.target, "bin", "python"));
    expect(readFileSync(options.githubEnvironment, "utf8")).toBe(
      `COMMONS_PYTHON_CLI=${result.cli}\nCOMMONS_PYTHON_BIN=${result.interpreter}\nCOMMONS_PYTHON_SOURCE=${result.source}\n`,
    );
  });

  it("rejects an archive digest mismatch before installation", () => {
    const options = fixture();
    expect(() => installPythonOracle({...options, expectedArchiveSha256: "0".repeat(64)}))
      .toThrow("archive digest mismatch");
  });

  it("removes a partially installed package when its digest differs", () => {
    const options = fixture();
    expect(() => installPythonOracle({...options, expectedPackageSha256: "0".repeat(64)}))
      .toThrow("digest mismatch");
    expect(() => readFileSync(join(options.target, "bin", "commons"))).toThrow();
  });

  it("rejects link entries before installing an archive", () => {
    const options = fixture();
    const stagingRoot = join(dirname(options.repositoryRoot), "archive-staging");
    symlinkSync(
      "pyproject.toml",
      join(stagingRoot, "commons-python-oracle", "linked-config"),
    );
    rmSync(options.archive);
    createTar(
      {
        cwd: stagingRoot,
        file: options.archive,
        gzip: true,
        portable: true,
        sync: true,
      },
      ["commons-python-oracle"],
    );
    options.expectedArchiveSha256 = sha256File(options.archive);

    expect(() => installPythonOracle(options)).toThrow("unsupported entry");
    expect(() => readFileSync(join(options.target, "bin", "commons"))).toThrow();
  });
});
