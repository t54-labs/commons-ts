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
  CODEX_RUNTIME_HOOK_EVENTS,
  createCodexRuntimeHookCommands,
  inspectCodexRuntimeHooks,
  installCodexRuntimeHooks,
  mergeCodexRuntimeHooks,
  uninstallCodexRuntimeHooks,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-codex-hooks-"));
  temporaryDirectories.push(root);
  return root;
}

const commands = {
  command:
    "/opt/node /opt/commons.js --json runtime hook --target codex --managed-by commons-runtime-codex-v1",
  commandWindows:
    "C:\\node.exe C:\\commons.js --json runtime hook --target codex --managed-by commons-runtime-codex-v1",
};

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Codex runtime hook installation", () => {
  it("encodes Windows commands so cmd expansion cannot reinterpret path characters", () => {
    const generated = createCodexRuntimeHookCommands(
      "C:\\Program Files\\Node %TEMP%!\\node.exe",
      "C:\\Users\\O'Brien & Team\\commons.js",
    );
    const encoded = /-EncodedCommand ([A-Za-z0-9+/=]+)$/u.exec(generated.commandWindows)?.[1];
    expect(encoded).toBeDefined();
    const script = Buffer.from(encoded ?? "", "base64").toString("utf16le");
    expect(script).toContain("'C:\\Program Files\\Node %TEMP%!\\node.exe'");
    expect(script).toContain("'C:\\Users\\O''Brien & Team\\commons.js'");
    expect(generated.commandWindows).not.toContain("%TEMP%");
  });

  it("merges every Commons event while preserving unrelated handlers and metadata", () => {
    const unrelated = {type: "command", command: "echo user-hook"};
    const existing = {
      description: "User hooks",
      custom: {keep: true},
      hooks: {
        PreToolUse: [{matcher: "Bash", hooks: [unrelated]}],
        SessionStart: [{
          matcher: "startup",
          hooks: [
            unrelated,
            {
              type: "command",
              command:
                "/old/commons --json runtime hook --target codex --managed-by commons-runtime-codex-v1",
            },
          ],
        }],
        UnknownFutureEvent: [{hooks: [unrelated]}],
      },
    };

    const merged = mergeCodexRuntimeHooks(existing, commands);
    expect(merged).toMatchObject({description: "User hooks", custom: {keep: true}});
    const hooks = merged["hooks"] as Record<string, unknown[]>;
    expect(Object.keys(hooks)).toEqual(expect.arrayContaining([
      ...CODEX_RUNTIME_HOOK_EVENTS,
      "UnknownFutureEvent",
    ]));
    expect(JSON.stringify(merged)).toContain("echo user-hook");
    expect(JSON.stringify(merged)).not.toContain("/old/commons");
    for (const event of CODEX_RUNTIME_HOOK_EVENTS) {
      expect(JSON.stringify(hooks[event])).toContain(commands.command);
    }
  });

  it("preserves marker-only commands that do not invoke the Commons runtime", () => {
    const forged = {
      type: "command",
      command: "printf '%s' '--managed-by commons-runtime-codex-v1'",
    };
    const merged = mergeCodexRuntimeHooks({
      hooks: {SessionEnd: [{hooks: [forged]}]},
    }, commands);

    expect((merged["hooks"] as Record<string, unknown>)["SessionEnd"])
      .toEqual([{hooks: [forged]}]);
  });

  it("installs and refreshes user hooks atomically without duplicating Commons groups", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(home, {recursive: true});
    mkdirSync(project, {recursive: true});

    const first = installCodexRuntimeHooks({home, project, scope: "user", ...commands});
    expect(first).toMatchObject({ok: true, scope: "user", requires_trust: true});
    expect(first.events).toEqual(CODEX_RUNTIME_HOOK_EVENTS);
    expect(lstatSync(first.path).mode & 0o777).toBe(0o644);
    const original = JSON.parse(readFileSync(first.path, "utf8")) as Record<string, unknown>;
    const second = installCodexRuntimeHooks({home, project, scope: "user", ...commands});
    expect(second.path).toBe(first.path);
    expect(JSON.parse(readFileSync(second.path, "utf8"))).toEqual(original);
    expect(inspectCodexRuntimeHooks({home, project, scope: "user", ...commands})).toMatchObject({
      configured: true,
      up_to_date: true,
      missing_events: [],
      owned_handler_count: CODEX_RUNTIME_HOOK_EVENTS.length,
    });
  });

  it("supports an isolated project hook file", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    mkdirSync(home, {recursive: true});
    mkdirSync(project, {recursive: true});

    const result = installCodexRuntimeHooks({home, project, scope: "project", ...commands});
    expect(result.path).toBe(join(project, ".codex", "hooks.json"));
    expect(inspectCodexRuntimeHooks({home, project, scope: "user", ...commands})).toMatchObject({
      configured: false,
      up_to_date: false,
    });
  });

  it("uninstalls only Commons-owned handlers and preserves unrelated configuration", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    const codex = join(home, ".codex");
    mkdirSync(codex, {recursive: true});
    mkdirSync(project, {recursive: true});
    const path = join(codex, "hooks.json");
    writeFileSync(path, `${JSON.stringify({
      description: "keep",
      hooks: {
        PreToolUse: [{matcher: "Bash", hooks: [{type: "command", command: "echo keep"}]}],
        UnknownFutureEvent: [{hooks: [{type: "command", command: "echo future"}]}],
      },
    }, null, 2)}\n`, "utf8");
    installCodexRuntimeHooks({home, project, scope: "user", ...commands});

    const removed = uninstallCodexRuntimeHooks({home, project, scope: "user", ...commands});
    expect(removed).toMatchObject({
      ok: true,
      configured: false,
      removed_handler_count: CODEX_RUNTIME_HOOK_EVENTS.length,
    });
    const content = readFileSync(path, "utf8");
    expect(content).toContain("echo keep");
    expect(content).toContain("echo future");
    expect(content).toContain('"description": "keep"');
    expect(content).not.toContain("commons-runtime-codex-v1");
    expect(uninstallCodexRuntimeHooks({home, project, scope: "user", ...commands}))
      .toMatchObject({removed_handler_count: 0, configured: false});
  });

  it("refuses malformed JSON and leaves the original file unchanged", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    const codex = join(home, ".codex");
    mkdirSync(codex, {recursive: true});
    mkdirSync(project, {recursive: true});
    const path = join(codex, "hooks.json");
    writeFileSync(path, "{not json\n", "utf8");
    chmodSync(path, 0o600);

    expect(() => installCodexRuntimeHooks({home, project, scope: "user", ...commands}))
      .toThrowError(/invalid Codex hooks JSON/u);
    expect(readFileSync(path, "utf8")).toBe("{not json\n");
  });

  it("refuses a symlinked Codex hook directory", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    const target = join(root, "target");
    mkdirSync(home, {recursive: true});
    mkdirSync(project, {recursive: true});
    mkdirSync(target, {recursive: true});
    symlinkSync(target, join(home, ".codex"));

    expect(() => installCodexRuntimeHooks({home, project, scope: "user", ...commands}))
      .toThrowError(/unsafe Codex hook destination/u);
  });

  it("refuses to overwrite hooks while another Commons mutation owns the lock", () => {
    const root = temporaryRoot();
    const home = join(root, "home");
    const project = join(root, "project");
    const codex = join(home, ".codex");
    mkdirSync(codex, {recursive: true});
    mkdirSync(project, {recursive: true});
    const lock = join(codex, "hooks.json.commons.lock");
    writeFileSync(lock, "busy\n", {mode: 0o600});

    expect(() => installCodexRuntimeHooks({home, project, scope: "user", ...commands}))
      .toThrowError(/another process/u);
    expect(readFileSync(lock, "utf8")).toBe("busy\n");
  });
});
