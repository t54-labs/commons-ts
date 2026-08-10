import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createCommonsPaths} from "../config/index.js";
import type {CommonsPaths, IdentityProfileStore} from "../config/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {
  assertRuntimeSmokePathSafe,
  prepareRuntimeSmoke,
  runBuiltinE2E,
  verifyRuntimeSmoke,
} from "../self-test/index.js";
import {parseOptions} from "./argv.js";
import {localCommand, localPositional, localUsage} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

export interface TestCommandDependencies {
  cwd: string;
  paths: CommonsPaths;
  identity: IdentityProfileStore;
  local(paths?: CommonsPaths): {coordinator: LocalCoordinator; close(): void};
}

type TestE2EResult = ReturnType<typeof runBuiltinE2E>;

export function testE2EExitCode(value: TestE2EResult): number {
  const unknownScenario = "error" in value && "available" in value;
  return value.ok || unknownScenario ? 0 : 1;
}

function option(
  options: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return options[name.replaceAll("-", "_")];
}

export function executeTestCommand(
  argv: readonly string[],
  dependencies: TestCommandDependencies,
): LocalCommandResult {
  const usage = localUsage(["test"], "{e2e,runtime} ...");
  const selected = localCommand(argv, ["e2e", "runtime"], "test_cmd", usage);

  if (selected.command === "e2e") {
    const e2eUsage = localUsage(
      ["test", "e2e"],
      "[--scenario SCENARIO] [--agents AGENTS] [--keep-artifacts] [--isolated] [--strict]",
    );
    const options = parseOptions(
      selected.rest,
      [
        {name: "--scenario"},
        {name: "--agents"},
        {name: "--keep-artifacts", flag: true},
        {name: "--isolated", flag: true},
        {name: "--strict", flag: true},
      ],
      e2eUsage,
    );
    const keepArtifacts = option(options, "keep-artifacts") === "true";
    const isolated = option(options, "isolated") === "true";
    const strict = option(options, "strict") === "true";
    const isolatedHome = isolated
      ? mkdtempSync(join(tmpdir(), "commons-e2e-home-"))
      : null;
    let session: ReturnType<TestCommandDependencies["local"]> | null = null;
    try {
      session = dependencies.local(
        isolatedHome === null
          ? dependencies.paths
          : createCommonsPaths({COMMONS_HOME: isolatedHome}),
      );
      const value = runBuiltinE2E(
        session.coordinator,
        option(options, "scenario") ?? "golden-path",
        option(options, "agents") ?? "fake,fake",
        keepArtifacts,
      );
      return {
        value:
          keepArtifacts && isolatedHome !== null
            ? {...value, artifacts_dir: isolatedHome}
            : value,
        exitCode: strict ? testE2EExitCode(value) : 0,
      };
    } finally {
      session?.close();
      if (isolatedHome !== null && !keepArtifacts) {
        rmSync(isolatedHome, {force: true, recursive: true});
      }
    }
  }

  const runtimeUsage = localUsage(["test", "runtime"], "{prepare,verify} ...");
  const runtime = localCommand(
    selected.rest,
    ["prepare", "verify"],
    "runtime_cmd",
    runtimeUsage,
  );
  if (runtime.command === "prepare") {
    const prepareUsage = localUsage(
      ["test", "runtime", "prepare"],
      "[--scenario SCENARIO] [--agents AGENTS] [--project-dir PROJECT_DIR]",
    );
    const options = parseOptions(
      runtime.rest,
      [{name: "--scenario"}, {name: "--agents"}, {name: "--project-dir"}],
      prepareUsage,
    );
    assertRuntimeSmokePathSafe(dependencies.paths);
    const session = dependencies.local();
    try {
      return {
        value: prepareRuntimeSmoke(
          {
            paths: dependencies.paths,
            identity: dependencies.identity,
            coordinator: session.coordinator,
            cwd: dependencies.cwd,
          },
          {
            scenario: option(options, "scenario") ?? "skill-handshake",
            agents: option(options, "agents") ?? "codex,claude-code",
            projectDir: option(options, "project-dir") ?? dependencies.cwd,
          },
        ),
        exitCode: 0,
      };
    } finally {
      session.close();
    }
  }

  const verifyUsage = localUsage(["test", "runtime", "verify"], "run_id");
  const run = localPositional(runtime.rest, "run_id", verifyUsage);
  parseOptions(run.rest, [], verifyUsage);
  assertRuntimeSmokePathSafe(dependencies.paths);
  const session = dependencies.local();
  try {
    return {
      value: verifyRuntimeSmoke(
        {
          paths: dependencies.paths,
          identity: dependencies.identity,
          coordinator: session.coordinator,
          cwd: dependencies.cwd,
        },
        run.value,
      ),
      exitCode: 0,
    };
  } finally {
    session.close();
  }
}
