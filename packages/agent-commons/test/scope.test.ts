import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  statSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import {mkdir, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {spawnSync} from "node:child_process";
import {Worker} from "node:worker_threads";
import {fileURLToPath} from "node:url";
import {parse} from "smol-toml";
import {afterEach, describe, expect, it} from "vitest";
import {CommonsError} from "../src/contracts/index.js";
import {createCommonsPaths, createScopeManager} from "../src/config/index.js";
import {scopePathVariants} from "../src/config/scope.js";
import type {GitInspector} from "../src/config/index.js";

const temporaryDirectories: string[] = [];
const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const commonsCli = join(packageRoot, "dist", "cli", "commons.js");

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-scope-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function fakeGit(root: string | null, remoteUrl: string | null = null): GitInspector {
  return {
    findRoot: () => root,
    remoteUrl: () => remoteUrl,
  };
}

function invokeScopeCli(home: string, ...argv: string[]): Record<string, unknown> {
  const result = spawnSync(process.execPath, [commonsCli, ...argv, "--json"], {
    encoding: "utf8",
    env: {...process.env, COMMONS_HOME: home},
  });
  expect(result.status).toBe(0);
  expect(result.stderr).toBe("");
  return JSON.parse(result.stdout) as Record<string, unknown>;
}

interface ScopeRuleWorker {
  ready: Promise<void>;
  done: Promise<void>;
  worker: Worker;
}

function runScopeRuleWorker(
  home: string,
  index: number,
  gate: SharedArrayBuffer,
): ScopeRuleWorker {
  const source = String.raw`
    const {parentPort, workerData} = require("node:worker_threads");
    void (async () => {
      const {createCommonsPaths, createScopeManager} = await import(workerData.moduleUrl);
      const manager = createScopeManager({
        paths: createCommonsPaths({COMMONS_HOME: workerData.home}),
      });
      parentPort.postMessage("ready");
      Atomics.wait(new Int32Array(workerData.gate), 0, 0);
      manager.addRule({
        matchPath: "/workspace/" + String(workerData.index),
        mode: "local",
        scope: "scope-" + String(workerData.index),
      });
      parentPort.postMessage("done");
    })().catch((error) => {
      throw error;
    });
  `;
  const worker = new Worker(source, {
    eval: true,
    workerData: {
      moduleUrl: new URL("../dist/config/index.js", import.meta.url).href,
      home,
      index,
      gate,
    },
  });
  let resolveReady!: () => void;
  const ready = new Promise<void>((resolve) => {
    resolveReady = resolve;
  });
  const done = new Promise<void>((resolve, reject) => {
    worker.on("message", (message: unknown) => {
      if (message === "ready") resolveReady();
      if (message === "done") resolve();
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) reject(new Error(`scope rule worker exited with ${code}`));
    });
  });
  return {ready, done, worker};
}

afterEach(async () => {
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, {force: true, recursive: true})),
  );
});

describe("scope-first workspace enrollment", () => {
  it("returns unknown without creating or enrolling state", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const canonicalWorkspace = realpathSync.native(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const manager = createScopeManager({paths, git: fakeGit(null)});

    expect(manager.resolve(workspace)).toEqual({
      mode: "unknown",
      source: "default",
      workspace: canonicalWorkspace,
      project_config: join(canonicalWorkspace, ".commons", "project.toml"),
      remote: null,
      project: null,
      scope: null,
      needs_user_decision: true,
      prompt:
        "This workspace has no Commons scope. Ask the user whether it should be remote work, local-only, or disabled before registering with Commons.",
    });
  });

  it("enrolls a Git workspace remotely and round-trips untrusted TOML strings", async () => {
    const root = makeTemporaryDirectory();
    const repository = join(root, "repo");
    const nested = join(repository, "packages", "api");
    await mkdir(nested, {recursive: true});
    const canonicalRepository = realpathSync.native(repository);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const manager = createScopeManager({paths, git: fakeGit(repository)});
    const project = "fixture-\"project\nnext";

    expect(
      manager.enroll({
        workspace: nested,
        mode: "remote",
        remote: "default",
        project,
        scope: "work",
      }),
    ).toMatchObject({
      mode: "remote",
      source: "project",
      workspace: canonicalRepository,
      remote: "default",
      project,
      scope: "work",
      needs_user_decision: false,
    });

    const projectConfig = join(canonicalRepository, ".commons", "project.toml");
    expect(readFileSync(projectConfig, "utf8")).toBe(
      '[commons]\nmode = "remote"\nremote = "default"\nproject = "fixture-\\"project\\nnext"\nscope = "work"\n',
    );
    expect(manager.resolve(nested).project_config).toBe(projectConfig);
    expect(statSync(join(canonicalRepository, ".commons")).mode & 0o777).toBe(0o700);
    expect(statSync(projectConfig).mode & 0o777).toBe(0o600);
  });

  it("keeps the previous enrollment when atomic publication fails", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    createScopeManager({paths, git: fakeGit(null)}).enroll({workspace, mode: "local"});
    const manager = createScopeManager({
      paths,
      git: fakeGit(null),
      writeFaultInjector: (boundary) => {
        if (boundary === "before-publish") throw new Error("injected-before-publish");
      },
    });

    expect(() => manager.enroll({workspace, mode: "disabled"})).toThrow(
      "injected-before-publish",
    );
    expect(createScopeManager({paths, git: fakeGit(null)}).resolve(workspace).mode).toBe("local");
    expect(readdirSync(join(workspace, ".commons"))).toEqual(["project.toml"]);
  });

  it("refuses to publish enrollment through a symbolic .commons directory", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    await mkdir(workspace);
    await mkdir(outside);
    symlinkSync(outside, join(workspace, ".commons"), "dir");
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(() => manager.enroll({workspace, mode: "local"})).toThrowError(
      expect.objectContaining({code: "unsafe_config_directory"}),
    );
    expect(readdirSync(outside)).toEqual([]);
  });

  it.runIf(process.platform !== "win32")("refuses to resolve through a symbolic .commons directory", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const outside = join(root, "outside");
    await mkdir(workspace);
    await mkdir(outside);
    writeFileSync(
      join(outside, "project.toml"),
      '[commons]\nmode = "remote"\nremote = "default"\nproject = "outside"\n',
      {mode: 0o600},
    );
    symlinkSync(outside, join(workspace, ".commons"), "dir");
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(() => manager.resolve(workspace)).toThrowError(
      expect.objectContaining({code: "unsafe_config_file"}),
    );
  });

  it.each([
    {mode: "local" as const, expectedScope: "local"},
    {mode: "disabled" as const, expectedScope: "disabled"},
  ])("supplies the default scope for $mode enrollment", async ({mode, expectedScope}) => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(manager.enroll({workspace, mode})).toMatchObject({
      mode,
      scope: expectedScope,
      remote: null,
      project: null,
    });
  });

  it("resolves the first matching global path or Git remote rule", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "work", "api");
    await mkdir(workspace, {recursive: true});
    const canonicalWorkspace = realpathSync.native(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const manager = createScopeManager({
      paths,
      git: fakeGit(workspace, "git@github.com:t54-labs/fixture.git"),
    });

    manager.addRule({
      matchPath: join(root, "personal", "*"),
      mode: "disabled",
    });
    manager.addRule({
      matchGitRemote: "git@github.com:t54-labs/*.git",
      mode: "remote",
      remote: "default",
      project: "fixture-team",
      scope: "work",
    });

    expect(manager.resolve(workspace)).toMatchObject({
      mode: "remote",
      source: "global-rule",
      workspace: canonicalWorkspace,
      project_config: paths.config,
      remote: "default",
      project: "fixture-team",
      scope: "work",
    });
    expect(statSync(paths.config).mode & 0o777).toBe(0o600);
  });

  it.runIf(process.platform !== "win32")(
    "matches segment-aware /tmp aliases for Darwin roots, descendants, and globs",
    () => {
      const cases = [
        {pattern: "/tmp", workspace: "/tmp", scope: "tmp-root"},
        {pattern: "/tmp", workspace: "/private/tmp", scope: "private-tmp-root"},
        {pattern: "/private/tmp", workspace: "/tmp", scope: "tmp-root-from-private"},
        {pattern: "/private/tmp", workspace: "/private/tmp", scope: "private-tmp-root-self"},
        {pattern: "/tmp/commons-scope-descendant", workspace: "/private/tmp/commons-scope-descendant", scope: "tmp-descendant"},
        {pattern: "/private/tmp/commons-scope-descendant", workspace: "/tmp/commons-scope-descendant", scope: "private-tmp-descendant"},
        {pattern: "/tmp/**", workspace: "/private/tmp/commons-scope-glob/nested", scope: "tmp-glob"},
        {pattern: "/private/tmp/*", workspace: "/tmp/commons-scope-glob", scope: "private-tmp-glob"},
      ];

      for (const testCase of cases) {
        const root = makeTemporaryDirectory();
        const manager = createScopeManager({
          paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
          git: fakeGit(null),
          platform: "darwin",
        });
        manager.addRule({matchPath: testCase.pattern, mode: "local", scope: testCase.scope});
        expect(manager.resolve(testCase.workspace)).toMatchObject({
          mode: "local",
          source: "global-rule",
          scope: testCase.scope,
        });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "does not alias lookalikes and preserves the first matching rule",
    () => {
      const root = makeTemporaryDirectory();
      const manager = createScopeManager({
        paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
        git: fakeGit(null),
        platform: "darwin",
      });

      manager.addRule({matchPath: "/tmp/**", mode: "disabled", scope: "first"});
      manager.addRule({matchPath: "/private/tmp/commons-scope-precedence", mode: "local", scope: "second"});

      expect(manager.resolve("/private/tmp/commons-scope-precedence")).toMatchObject({
        mode: "disabled",
        source: "global-rule",
        scope: "first",
      });
      for (const workspace of ["/tmpfoo/commons-scope", "/private/tmpfoo/commons-scope"]) {
        expect(manager.resolve(workspace)).toMatchObject({
          mode: "unknown",
          source: "default",
          needs_user_decision: true,
        });
      }
    },
  );

  it.runIf(process.platform !== "win32")(
    "keeps Linux /tmp spellings distinct for exact paths, globs, and rule precedence",
    () => {
      expect(scopePathVariants("/tmp", "linux")).toEqual(["/tmp"]);
      expect(scopePathVariants("/private/tmp", "linux")).toEqual(["/private/tmp"]);
      expect(scopePathVariants("/tmp/**", "linux")).toEqual(["/tmp/**"]);
      expect(scopePathVariants("/private/tmp/**", "linux")).toEqual(["/private/tmp/**"]);

      const root = makeTemporaryDirectory();
      const manager = createScopeManager({
        paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
        git: fakeGit(null),
        platform: "linux",
      });
      manager.addRule({matchPath: "/private/tmp/**", mode: "local", scope: "private-first"});
      manager.addRule({matchPath: "/tmp/**", mode: "disabled", scope: "tmp-second"});

      expect(manager.resolve("/tmp/commons-scope-precedence")).toMatchObject({
        mode: "disabled",
        source: "global-rule",
        scope: "tmp-second",
      });
      expect(manager.resolve("/private/tmp/commons-scope-precedence")).toMatchObject({
        mode: "local",
        source: "global-rule",
        scope: "private-first",
      });
    },
  );

  it.runIf(process.platform !== "win32")(
    "preserves the existing descendant-only /var alias contract across platforms",
    () => {
      const descendantRoot = makeTemporaryDirectory();
      const descendantManager = createScopeManager({
        paths: createCommonsPaths({COMMONS_HOME: join(descendantRoot, "home")}),
        git: fakeGit(null),
        platform: "linux",
      });
      descendantManager.addRule({matchPath: "/var/**", mode: "local"});
      expect(descendantManager.resolve("/private/var/commons-scope")).toMatchObject({
        mode: "local",
        source: "global-rule",
      });

      const exactRoot = makeTemporaryDirectory();
      const exactManager = createScopeManager({
        paths: createCommonsPaths({COMMONS_HOME: join(exactRoot, "home")}),
        git: fakeGit(null),
        platform: "darwin",
      });
      exactManager.addRule({matchPath: "/var", mode: "local"});
      expect(exactManager.resolve("/private/var")).toMatchObject({
        mode: "unknown",
        source: "default",
      });
    },
  );

  it.runIf(process.platform === "darwin")(
    "resolves a persisted /tmp global rule from its /private/tmp spelling in a CLI process",
    () => {
      const root = makeTemporaryDirectory();
      const workspace = mkdtempSync("/tmp/commons-scope-process-");
      temporaryDirectories.push(workspace);
      const privateWorkspace = realpathSync.native(workspace);
      const home = join(root, "home");

      expect(privateWorkspace.startsWith("/private/tmp/")).toBe(true);
      invokeScopeCli(
        home,
        "scope",
        "rule",
        "add",
        "--match-path",
        workspace,
        "--mode",
        "local",
        "--scope",
        "tmp-process",
      );
      expect(invokeScopeCli(home, "scope", "resolve", "--workspace", privateWorkspace)).toMatchObject({
        mode: "local",
        source: "global-rule",
        scope: "tmp-process",
        needs_user_decision: false,
      });
    },
  );

  it("preserves every global rule during concurrent process writes", async () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "home");
    const gate = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const workers = Array.from({length: 12}, (_, index) =>
      runScopeRuleWorker(home, index, gate),
    );
    try {
      await Promise.all(workers.map((worker) => worker.ready));
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0, workers.length);
      await Promise.all(workers.map((worker) => worker.done));
    } finally {
      await Promise.allSettled(workers.map((worker) => worker.worker.terminate()));
    }

    const paths = createCommonsPaths({COMMONS_HOME: home});
    const configuration = parse(readFileSync(paths.config, "utf8")) as {
      workspace_rules: Array<{match_path: string; scope: string}>;
    };
    expect(configuration.workspace_rules).toHaveLength(workers.length);
    expect(configuration.workspace_rules.map((rule) => rule.match_path).toSorted()).toEqual(
      Array.from({length: workers.length}, (_, index) => `/workspace/${String(index)}`).toSorted(),
    );
    expect(statSync(paths.config).mode & 0o777).toBe(0o600);
    expect(statSync(join(paths.state, "configuration-mutex.db")).mode & 0o777).toBe(0o600);
  }, 30_000);

  it("rejects invalid and incomplete scope entries", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    await mkdir(workspace);
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(() => manager.enroll({workspace, mode: "remote"})).toThrowError(
      expect.objectContaining({message: "remote Commons scope requires --remote and --project"}),
    );
    expect(() =>
      manager.addRule({mode: "local"}),
    ).toThrowError("workspace rule requires --match-path or --match-git-remote");
    expect(() => manager.resolve(workspace)).not.toThrow(CommonsError);
  });

  it("rejects oversized project scope configuration before TOML parsing", async () => {
    const root = makeTemporaryDirectory();
    const workspace = join(root, "workspace");
    const configurationDirectory = join(workspace, ".commons");
    await mkdir(configurationDirectory, {recursive: true});
    const projectConfig = join(configurationDirectory, "project.toml");
    writeFileSync(projectConfig, "", {mode: 0o600});
    truncateSync(projectConfig, 1_048_576 + 1);
    const manager = createScopeManager({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      git: fakeGit(null),
    });

    expect(() => manager.resolve(workspace)).toThrowError(
      expect.objectContaining({code: "scope_config_too_large"}),
    );
  });
});
