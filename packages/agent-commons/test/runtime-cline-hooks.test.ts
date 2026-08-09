import {spawnSync} from "node:child_process";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  CLINE_RUNTIME_HOOK_EVENTS,
  CLINE_RUNTIME_HOOK_FILES,
  createClineRuntimeHookCommand,
  createClineRuntimeHookScript,
  inspectClineRuntimeHooks,
  installClineRuntimeHooks,
  uninstallClineRuntimeHooks,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-cline-hooks-"));
  temporaryDirectories.push(root);
  return root;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Cline runtime hook installation", () => {
  it("bounds input and fails closed when Commons cannot start or return valid JSON", () => {
    const root = temporaryRoot();
    const child = join(root, "child.mjs");
    const wrapper = join(root, "PreToolUse.mjs");
    writeFileSync(child, [
      'import {readFileSync} from "node:fs";',
      "const input = JSON.parse(readFileSync(0, \"utf8\"));",
      "process.stdout.write(JSON.stringify({cancel: input.hookName !== \"tool_call\"}));",
    ].join("\n"));
    writeFileSync(wrapper, createClineRuntimeHookScript(
      createClineRuntimeHookCommand(process.execPath, child),
      "tool_call",
    ));
    const executed = spawnSync(process.execPath, [wrapper], {
      encoding: "utf8",
      input: JSON.stringify({hookName: "tool_call"}),
    });
    expect(executed.status, executed.stderr).toBe(0);
    expect(JSON.parse(executed.stdout)).toEqual({cancel: false});

    writeFileSync(wrapper, createClineRuntimeHookScript(
      createClineRuntimeHookCommand(join(root, "missing-node"), child),
      "tool_call",
    ));
    const failed = spawnSync(process.execPath, [wrapper], {
      encoding: "utf8",
      input: JSON.stringify({hookName: "tool_call"}),
    });
    expect(failed.status, failed.stderr).toBe(0);
    expect(JSON.parse(failed.stdout)).toMatchObject({cancel: true});

    const invalidChild = join(root, "invalid-child.mjs");
    writeFileSync(invalidChild, 'process.stdout.write("not json\\n");\n');
    writeFileSync(wrapper, createClineRuntimeHookScript(
      createClineRuntimeHookCommand(process.execPath, invalidChild),
      "tool_call",
    ));
    const invalid = spawnSync(process.execPath, [wrapper], {
      encoding: "utf8",
      input: JSON.stringify({hookName: "tool_call"}),
    });
    expect(invalid.status, invalid.stderr).toBe(0);
    expect(JSON.parse(invalid.stdout)).toMatchObject({cancel: true});

    const oversized = spawnSync(process.execPath, [wrapper], {
      encoding: "utf8",
      input: Buffer.alloc(2 * 1024 * 1024, 120),
    });
    expect(oversized.status, oversized.stderr).toBe(0);
    expect(JSON.parse(oversized.stdout)).toMatchObject({
      cancel: true,
      errorMessage: expect.stringContaining("1 MiB"),
    });
  });

  it("installs current user hooks privately and idempotently", () => {
    const root = temporaryRoot();
    const cline = join(root, "cline-config");
    const project = join(root, "project");
    mkdirSync(project, {recursive: true});
    const command = createClineRuntimeHookCommand(
      "/opt/Node & Partners/node",
      "/opt/Agent Commons/commons.js",
    );
    const first = installClineRuntimeHooks({cline, project, scope: "user", ...command});
    expect(first).toMatchObject({
      ok: true,
      target: "cline",
      scope: "user",
      configured: true,
      up_to_date: true,
      owned_handler_count: CLINE_RUNTIME_HOOK_EVENTS.length,
      missing_events: [],
      conflicting_paths: [],
      blocking_events: ["tool_call"],
      host_failure_policy: "fail-open",
      requires_restart: true,
      requires_trust: false,
    });
    expect(first.installed_paths).toHaveLength(CLINE_RUNTIME_HOOK_EVENTS.length);
    for (const event of CLINE_RUNTIME_HOOK_EVENTS) {
      const path = join(first.path, CLINE_RUNTIME_HOOK_FILES[event]);
      expect(lstatSync(path).mode & 0o777).toBe(0o600);
      const content = readFileSync(path, "utf8");
      expect(content).toContain("commons-runtime-cline-v1");
      expect(content).toContain(JSON.stringify(event));
      expect(content).toContain(JSON.stringify(command.entrypoint));
    }
    const snapshot = readdirSync(first.path).map((name) => [name, readFileSync(join(first.path, name), "utf8")]);
    const second = installClineRuntimeHooks({cline, project, scope: "user", ...command});
    expect(second.installed_paths).toEqual([]);
    expect(readdirSync(first.path).map((name) => [name, readFileSync(join(first.path, name), "utf8")]))
      .toEqual(snapshot);

    const permissive = join(first.path, CLINE_RUNTIME_HOOK_FILES.agent_start);
    chmodSync(permissive, 0o666);
    expect(() => inspectClineRuntimeHooks({cline, project, scope: "user", ...command}))
      .toThrowError(/unsafe Cline hook destination/u);
    expect(() => installClineRuntimeHooks({cline, project, scope: "user", ...command}))
      .toThrowError(/unsafe Cline hook destination/u);
    expect(lstatSync(permissive).mode & 0o777).toBe(0o666);
  });

  it("uses project-local hooks and refuses to overwrite an unrelated event file", () => {
    const root = temporaryRoot();
    const cline = join(root, "cline-config");
    const project = join(root, "project");
    const hooks = join(project, ".cline", "hooks");
    mkdirSync(hooks, {recursive: true});
    const collision = join(hooks, "PreToolUse.mjs");
    writeFileSync(collision, "// user-owned hook\n", "utf8");
    const location = {
      cline,
      project,
      scope: "project" as const,
      ...createClineRuntimeHookCommand(process.execPath, "/tmp/commons.js"),
    };
    expect(() => installClineRuntimeHooks(location)).toThrowError(/already owned/u);
    expect(readFileSync(collision, "utf8")).toBe("// user-owned hook\n");
    expect(readdirSync(hooks)).toEqual([".commons-file-lock-mutex.db", "PreToolUse.mjs"]);
    expect(inspectClineRuntimeHooks(location)).toMatchObject({
      configured: false,
      up_to_date: false,
      conflicting_paths: [collision],
    });
  });

  it("uninstalls only Commons-owned files and preserves other Cline hooks", () => {
    const root = temporaryRoot();
    const cline = join(root, "cline-config");
    const project = join(root, "project");
    mkdirSync(project, {recursive: true});
    const location = {
      cline,
      project,
      scope: "user" as const,
      ...createClineRuntimeHookCommand(process.execPath, "/tmp/commons.js"),
    };
    const installed = installClineRuntimeHooks(location);
    const unrelated = join(installed.path, "PreToolUse.sh");
    const unsupported = join(installed.path, "PreCompact.mjs");
    writeFileSync(unrelated, "#!/bin/sh\nexit 0\n");
    writeFileSync(unsupported, "// keep future hook\n");
    const removed = uninstallClineRuntimeHooks(location);
    expect(removed).toMatchObject({
      ok: true,
      configured: false,
      removed_handler_count: CLINE_RUNTIME_HOOK_EVENTS.length,
      requires_restart: true,
    });
    expect(readFileSync(unrelated, "utf8")).toContain("exit 0");
    expect(readFileSync(unsupported, "utf8")).toContain("keep future hook");
    expect(uninstallClineRuntimeHooks(location).removed_handler_count).toBe(0);
  });

  it("removes strict obsolete Commons hooks without trusting a forged marker", () => {
    const root = temporaryRoot();
    const cline = join(root, "cline-config");
    const project = join(root, "project");
    mkdirSync(project, {recursive: true});
    const location = {
      cline,
      project,
      scope: "user" as const,
      ...createClineRuntimeHookCommand(process.execPath, "/tmp/commons.js"),
    };
    const installed = installClineRuntimeHooks(location);
    const obsolete = join(installed.path, "TaskComplete.mjs");
    const userHook = join(installed.path, "TaskCancel.mjs");
    writeFileSync(
      obsolete,
      createClineRuntimeHookScript(location, "agent_start")
        .replace('const event = "agent_start";', 'const event = "agent_end";'),
    );
    writeFileSync(
      userHook,
      "// Managed by agent-commons: commons-runtime-cline-v1\n// user-owned cancellation hook\n",
    );
    expect(inspectClineRuntimeHooks(location)).toMatchObject({
      configured: true,
      up_to_date: false,
      legacy_owned_paths: [obsolete],
      owned_handler_count: CLINE_RUNTIME_HOOK_EVENTS.length + 1,
    });

    const refreshed = installClineRuntimeHooks(location);
    expect(refreshed.removed_legacy_paths).toEqual([obsolete]);
    expect(refreshed).toMatchObject({up_to_date: true, legacy_owned_paths: []});
    expect(readFileSync(userHook, "utf8")).toContain("user-owned cancellation hook");
  });

  it("rejects symlinked hook directories and a concurrent Commons lock", () => {
    const root = temporaryRoot();
    const cline = join(root, "cline-config");
    const target = join(root, "target");
    const project = join(root, "project");
    mkdirSync(cline, {recursive: true});
    mkdirSync(target, {recursive: true});
    mkdirSync(project, {recursive: true});
    symlinkSync(target, join(cline, "hooks"));
    const location = {
      cline,
      project,
      scope: "user" as const,
      ...createClineRuntimeHookCommand(process.execPath, "/tmp/commons.js"),
    };
    expect(() => inspectClineRuntimeHooks(location)).toThrowError(/unsafe Cline hook destination/u);
    expect(() => installClineRuntimeHooks(location)).toThrowError(/unsafe Cline hook destination/u);

    rmSync(join(cline, "hooks"));
    mkdirSync(join(cline, "hooks"));
    const lock = join(cline, "hooks", ".commons-runtime-cline.lock");
    writeFileSync(lock, "busy\n");
    chmodSync(lock, 0o600);
    expect(() => installClineRuntimeHooks(location)).toThrowError(/another Commons process/u);
    expect(readFileSync(lock, "utf8")).toBe("busy\n");
  });
});
