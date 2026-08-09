import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  CLAUDE_RUNTIME_HOOK_EVENTS,
  createClaudeRuntimeHookCommand,
  inspectClaudeRuntimeHookDisablement,
  inspectClaudeRuntimeHooks,
  installClaudeRuntimeHooks,
  mergeClaudeRuntimeHooks,
  uninstallClaudeRuntimeHooks,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-claude-hooks-"));
  temporaryDirectories.push(root);
  return root;
}

const command = {
  command: "/opt/Node & Partners/node",
  args: [
    "/opt/Agent Commons/commons.js",
    "--json",
    "runtime",
    "hook",
    "--target",
    "claude-code",
    "--managed-by",
    "commons-runtime-claude-v1",
  ],
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Claude Code runtime hook installation", () => {
  it("uses exec-form hooks so shell metacharacters remain literal arguments", () => {
    expect(createClaudeRuntimeHookCommand(
      "/Applications/Node & Tools/node",
      "/Users/O'Brien/Agent Commons/commons.js",
    )).toEqual({
      command: "/Applications/Node & Tools/node",
      args: [
        "/Users/O'Brien/Agent Commons/commons.js",
        "--json",
        "runtime",
        "hook",
        "--target",
        "claude-code",
        "--managed-by",
        "commons-runtime-claude-v1",
      ],
    });
    expect(() => createClaudeRuntimeHookCommand(
      "/usr/bin/node",
      "/tmp/${CLAUDE_PROJECT_DIR}/commons.js",
    )).toThrowError(/unsafe Claude Code hook cli_entrypoint/u);
  });

  it("merges every supported event and removes legacy owned events", () => {
    const unrelated = {type: "command", command: "echo user-hook"};
    const existing = {
      disableAllHooks: true,
      permissions: {allow: ["Read"]},
      hooks: {
        PreToolUse: [{matcher: "Bash", hooks: [unrelated]}],
        SessionStart: [{
          matcher: "startup",
          hooks: [
            unrelated,
            {
              type: "command",
              command: "/old/node",
              args: [
                "/old/commons",
                "--json",
                "runtime",
                "hook",
                "--target",
                "claude-code",
                "--managed-by",
                "commons-runtime-claude-v1",
              ],
            },
          ],
        }],
        SessionEnd: [{
          hooks: [{
            type: "command",
            command: "/old/node",
            args: [
              "/old/commons",
              "--json",
              "runtime",
              "hook",
              "--target",
              "claude-code",
              "--managed-by",
              "commons-runtime-claude-v1",
            ],
          }],
        }],
        UnknownFutureEvent: [{hooks: [unrelated]}],
      },
    };

    const merged = mergeClaudeRuntimeHooks(existing, command);
    expect(merged).toMatchObject({
      disableAllHooks: true,
      permissions: {allow: ["Read"]},
    });
    const hooks = merged["hooks"] as Record<string, unknown[]>;
    expect(Object.keys(hooks)).toEqual(expect.arrayContaining([
      ...CLAUDE_RUNTIME_HOOK_EVENTS,
      "UnknownFutureEvent",
    ]));
    expect(JSON.stringify(merged)).toContain("echo user-hook");
    expect(JSON.stringify(hooks["SessionEnd"])).not.toContain("commons-runtime-claude-v1");
    for (const event of CLAUDE_RUNTIME_HOOK_EVENTS) {
      expect(JSON.stringify(hooks[event])).toContain("commons-runtime-claude-v1");
      const handlers = hooks[event]?.flatMap((candidate) => {
        const group = candidate as {hooks?: Array<{args?: string[]}>};
        return group.hooks ?? [];
      }).filter((candidate) => candidate.args?.includes("commons-runtime-claude-v1")) ?? [];
      expect(handlers).toHaveLength(1);
      expect(handlers[0]?.args?.slice(-2)).toEqual(["--expected-event", event]);
    }
  });

  it("preserves marker-only handlers that do not invoke the Commons runtime", () => {
    const forged = {
      type: "command",
      command: "/bin/echo",
      args: ["--managed-by", "commons-runtime-claude-v1"],
    };
    const merged = mergeClaudeRuntimeHooks({
      hooks: {SessionEnd: [{hooks: [forged]}]},
    }, command);

    expect((merged["hooks"] as Record<string, unknown>)["SessionEnd"])
      .toEqual([{hooks: [forged]}]);
  });

  it("installs and refreshes an explicit user config directory idempotently", () => {
    const root = temporaryRoot();
    const config = join(root, "isolated-claude-config");
    const project = join(root, "project");
    mkdirSync(config, {recursive: true});
    mkdirSync(project, {recursive: true});
    const settingsPath = join(config, "settings.json");
    writeFileSync(settingsPath, `${JSON.stringify({
      disableAllHooks: true,
      hooks: {PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: "echo keep"}]}]},
    })}\n`, "utf8");
    chmodSync(settingsPath, 0o640);

    const first = installClaudeRuntimeHooks({config, project, scope: "user", ...command});
    expect(first).toMatchObject({
      ok: true,
      target: "claude-code",
      scope: "user",
      settings_scope: "user",
      requires_trust: false,
      configured: true,
      disabled: true,
      up_to_date: true,
      owned_handler_count: CLAUDE_RUNTIME_HOOK_EVENTS.length,
      missing_events: [],
    });
    expect(first.path).toBe(join(config, "settings.json"));
    expect(lstatSync(first.path).mode & 0o777).toBe(0o640);
    const original = JSON.parse(readFileSync(first.path, "utf8")) as Record<string, unknown>;
    const second = installClaudeRuntimeHooks({config, project, scope: "user", ...command});
    expect(JSON.parse(readFileSync(second.path, "utf8"))).toEqual(original);
    expect(inspectClaudeRuntimeHooks({config, project, scope: "user", ...command}))
      .toMatchObject({configured: true, disabled: true, up_to_date: true});
  });

  it("creates new Claude Code settings with private permissions", () => {
    const root = temporaryRoot();
    const config = join(root, "claude-config");
    const project = join(root, "project");
    mkdirSync(config, {recursive: true});
    mkdirSync(project, {recursive: true});

    const installed = installClaudeRuntimeHooks({config, project, scope: "user", ...command});
    expect(lstatSync(installed.path).mode & 0o777).toBe(0o600);
  });

  it("uses project-local settings without changing shared project settings", () => {
    const root = temporaryRoot();
    const config = join(root, "claude-config");
    const project = join(root, "project");
    mkdirSync(join(project, ".claude"), {recursive: true});
    mkdirSync(config, {recursive: true});
    const shared = join(project, ".claude", "settings.json");
    writeFileSync(shared, '{"permissions":{"allow":["Read"]}}\n', "utf8");

    const result = installClaudeRuntimeHooks({config, project, scope: "project", ...command});
    expect(result).toMatchObject({
      path: join(project, ".claude", "settings.local.json"),
      settings_scope: "local",
      requires_trust: true,
    });
    expect(readFileSync(shared, "utf8")).toBe('{"permissions":{"allow":["Read"]}}\n');
    expect(inspectClaudeRuntimeHooks({config, project, scope: "user", ...command}))
      .toMatchObject({configured: false});
  });

  it("resolves disableAllHooks by local, project, then user precedence", () => {
    const root = temporaryRoot();
    const config = join(root, "claude-config");
    const project = join(root, "project");
    const projectSettings = join(project, ".claude", "settings.json");
    const localSettings = join(project, ".claude", "settings.local.json");
    mkdirSync(config, {recursive: true});
    mkdirSync(join(project, ".claude"), {recursive: true});
    writeFileSync(join(config, "settings.json"), '{"disableAllHooks":true}\n');
    writeFileSync(projectSettings, '{"disableAllHooks":false}\n');

    expect(inspectClaudeRuntimeHookDisablement({config, project})).toEqual({
      disabled: false,
      paths: [],
    });
    writeFileSync(localSettings, '{"disableAllHooks":true}\n');
    expect(inspectClaudeRuntimeHookDisablement({config, project})).toEqual({
      disabled: true,
      paths: [localSettings],
    });
  });

  it("uninstalls only Commons-owned handlers and preserves unrelated settings", () => {
    const root = temporaryRoot();
    const config = join(root, "claude-config");
    const project = join(root, "project");
    mkdirSync(config, {recursive: true});
    mkdirSync(project, {recursive: true});
    const path = join(config, "settings.json");
    writeFileSync(path, `${JSON.stringify({
      model: "keep",
      hooks: {
        PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: "echo keep"}]}],
        UnknownFutureEvent: [{hooks: [{type: "command", command: "echo future"}]}],
      },
    }, null, 2)}\n`, "utf8");
    installClaudeRuntimeHooks({config, project, scope: "user", ...command});

    const removed = uninstallClaudeRuntimeHooks({config, project, scope: "user", ...command});
    expect(removed).toMatchObject({
      ok: true,
      configured: false,
      removed_handler_count: CLAUDE_RUNTIME_HOOK_EVENTS.length,
    });
    const content = readFileSync(path, "utf8");
    expect(content).toContain("echo keep");
    expect(content).toContain("echo future");
    expect(content).toContain('"model": "keep"');
    expect(content).not.toContain("commons-runtime-claude-v1");
    expect(uninstallClaudeRuntimeHooks({config, project, scope: "user", ...command}))
      .toMatchObject({removed_handler_count: 0, configured: false});
  });

  it("refuses malformed JSON and preserves the original settings file", () => {
    const root = temporaryRoot();
    const config = join(root, "claude-config");
    const project = join(root, "project");
    mkdirSync(config, {recursive: true});
    mkdirSync(project, {recursive: true});
    const path = join(config, "settings.json");
    writeFileSync(path, "{not json\n", "utf8");
    chmodSync(path, 0o600);

    expect(() => installClaudeRuntimeHooks({config, project, scope: "user", ...command}))
      .toThrowError(/invalid JSON in Claude Code settings/u);
    expect(readFileSync(path, "utf8")).toBe("{not json\n");
    expect(lstatSync(path).mode & 0o777).toBe(0o600);
  });

  it("refuses symlinked config directories and concurrent Commons mutations", () => {
    const root = temporaryRoot();
    const config = join(root, "claude-config");
    const target = join(root, "target");
    const project = join(root, "project");
    mkdirSync(target, {recursive: true});
    mkdirSync(project, {recursive: true});
    symlinkSync(target, config);
    expect(() => installClaudeRuntimeHooks({config, project, scope: "user", ...command}))
      .toThrowError(/unsafe Claude Code settings/u);

    rmSync(config);
    mkdirSync(config, {recursive: true});
    const lock = join(config, "settings.json.commons.lock");
    writeFileSync(lock, "busy\n", {mode: 0o600});
    expect(() => installClaudeRuntimeHooks({config, project, scope: "user", ...command}))
      .toThrowError(/another process/u);
    expect(readFileSync(lock, "utf8")).toBe("busy\n");
  });
});
