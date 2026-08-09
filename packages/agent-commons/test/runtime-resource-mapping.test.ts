import {
  linkSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it} from "vitest";
import {
  mapRuntimeToolResources,
  type RuntimeResourceMappingContext,
} from "../src/runtime-adapters/index.js";
import type {RuntimeHookEnvelope} from "../src/runtime-adapters/index.js";

let context: RuntimeResourceMappingContext;
const temporaryDirectories: string[] = [];

beforeEach(() => {
  const workspace = mkdtempSync(join(tmpdir(), "commons-runtime-resource-mapping-"));
  temporaryDirectories.push(workspace);
  mkdirSync(join(workspace, "docs"));
  mkdirSync(join(workspace, "src"));
  context = {
    workspace_root: workspace,
    workspace_key: "commons-team/example",
    git_branch: "main",
    device_key: "sergio-mac",
  };
});

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

function tool(
  name: string,
  input: Record<string, unknown>,
): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event: "tool_before",
    invocation_id: `codex:session_123:${name.replaceAll(" ", "-")}`,
    session_id: "session_123",
    turn_id: "turn_123",
    native_event: "PreToolUse",
    occurred_at: "2026-08-07T16:30:00Z",
    workspace: {cwd: context.workspace_root, roots: [context.workspace_root]},
    tool: {name, call_id: "tool_123", input},
  };
}

describe("runtime tool resource mapping", () => {
  it("keeps known read-only tools outside the lease path", () => {
    expect(mapRuntimeToolResources(tool("Read", {file_path: "src/index.ts"}), context))
      .toEqual({disposition: "read_only", resources: []});
    expect(mapRuntimeToolResources(tool("Bash", {command: "git status --short"}), context))
      .toEqual({disposition: "read_only", resources: []});
    expect(mapRuntimeToolResources(tool("Bash", {command: "git diff -- src/index.ts"}), context))
      .toEqual({disposition: "read_only", resources: []});
  });

  it("maps structured file writes and apply_patch files to sorted canonical paths", () => {
    expect(
      mapRuntimeToolResources(
        tool("Write", {
          file_path: join(context.workspace_root, "docs", "My Plan.md"),
          content: "private",
        }),
        context,
      ),
    ).toEqual({
      disposition: "guarded",
      resources: [
        {
          resource_id: "path:commons-team/example/docs/my%20plan.md",
          mode: "write",
          ttl: "15m",
          reason: "runtime file write",
        },
      ],
    });

    const patch = [
      "*** Begin Patch",
      "*** Update File: src/z.ts",
      "@@",
      "-old",
      "+new",
      "*** Add File: src/a.ts",
      "+export {};",
      "*** End Patch",
    ].join("\n");
    expect(mapRuntimeToolResources(tool("apply_patch", {command: patch}), context)).toEqual({
      disposition: "guarded",
      resources: [
        expect.objectContaining({resource_id: "path:commons-team/example/src/a.ts"}),
        expect.objectContaining({resource_id: "path:commons-team/example/src/z.ts"}),
      ],
    });
  });

  it("denies file writes outside the enrolled workspace", () => {
    expect(
      mapRuntimeToolResources(
        tool("Write", {file_path: "/private/another-team/secret.ts", content: "x"}),
        context,
      ),
    ).toMatchObject({
      disposition: "deny",
      reason_code: "runtime_path_outside_workspace",
    });
  });

  it("denies symlink and hard-link escapes while allowing a new canonical child", () => {
    const outside = mkdtempSync(join(tmpdir(), "commons-runtime-resource-outside-"));
    temporaryDirectories.push(outside);
    writeFileSync(join(outside, "secret.ts"), "outside\n");
    symlinkSync(outside, join(context.workspace_root, "linked-outside"));
    expect(
      mapRuntimeToolResources(
        tool("Write", {file_path: "linked-outside/secret.ts", content: "changed"}),
        context,
      ),
    ).toMatchObject({disposition: "deny", reason_code: "runtime_path_symlink"});

    symlinkSync(join(outside, "not-created.ts"), join(context.workspace_root, "dangling.ts"));
    expect(
      mapRuntimeToolResources(
        tool("Write", {file_path: "dangling.ts", content: "escaped"}),
        context,
      ),
    ).toMatchObject({disposition: "deny", reason_code: "runtime_path_symlink"});

    const owned = join(context.workspace_root, "src", "owned.ts");
    writeFileSync(owned, "owned\n");
    linkSync(owned, join(outside, "shared.ts"));
    expect(
      mapRuntimeToolResources(
        tool("Write", {file_path: "src/owned.ts", content: "changed"}),
        context,
      ),
    ).toMatchObject({disposition: "deny", reason_code: "runtime_path_hardlink"});

    expect(
      mapRuntimeToolResources(
        tool("Write", {file_path: "src/new/nested.ts", content: "new"}),
        context,
      ),
    ).toMatchObject({
      disposition: "guarded",
      resources: [expect.objectContaining({
        resource_id: "path:commons-team/example/src/new/nested.ts",
      })],
    });
  });

  it("maps raw Git mutations to repository or branch leases", () => {
    expect(mapRuntimeToolResources(tool("Bash", {command: "git push origin main"}), context))
      .toEqual({
        disposition: "guarded",
        resources: [
          {
            resource_id: "git-branch:commons-team/example/main",
            mode: "write",
            ttl: "15m",
            reason: "runtime git push",
          },
        ],
      });
    expect(mapRuntimeToolResources(tool("Bash", {command: "git fetch origin"}), context))
      .toEqual({
        disposition: "guarded",
        resources: [
          {
            resource_id: "git-repo:commons-team/example",
            mode: "write",
            ttl: "15m",
            reason: "runtime git mutation",
          },
        ],
      });
  });

  it("delegates explicit Commons wrappers instead of double-acquiring their lease", () => {
    expect(
      mapRuntimeToolResources(
        tool("Bash", {
          command:
            "commons git push --resource git-branch:commons-team/example/main --agent agent_123 -- git push origin main",
        }),
        context,
      ),
    ).toEqual({
      disposition: "delegated",
      resources: [
        {
          resource_id: "git-branch:commons-team/example/main",
          mode: "write",
          ttl: "15m",
          reason: "Commons guarded wrapper",
        },
      ],
    });
    expect(
      mapRuntimeToolResources(
        tool("Bash", {
          command: "commons run --resource path:commons-team/example -- npm test",
        }),
        context,
      ),
    ).toEqual({disposition: "delegated", resources: []});
    expect(
      mapRuntimeToolResources(
        tool("Bash", {command: "commons browser claim codex/default"}),
        context,
      ),
    ).toEqual({disposition: "delegated", resources: []});
  });

  it("guards Commons Doctor repairs instead of classifying them as read-only", () => {
    expect(
      mapRuntimeToolResources(tool("Bash", {command: "commons doctor --fix --json"}), context),
    ).toEqual({
      disposition: "guarded",
      resources: [
        {
          resource_id: "commons-state:commons-team/example",
          mode: "maintenance",
          ttl: "10m",
          reason: "runtime Commons Doctor repair",
        },
      ],
    });
    expect(
      mapRuntimeToolResources(tool("Bash", {command: "commons doctor --json"}), context),
    ).toEqual({disposition: "read_only", resources: []});
  });

  it("fails closed for unknown Commons commands and path-qualified impostors", () => {
    expect(
      mapRuntimeToolResources(tool("Bash", {command: "commons arbitrary-script deploy"}), context),
    ).toMatchObject({
      disposition: "deny",
      reason_code: "runtime_commons_command_unmapped",
    });
    expect(
      mapRuntimeToolResources(
        tool("Bash", {
          command:
            "/tmp/commons git push --resource git-branch:commons-team/example/main -- git push",
        }),
        context,
      ),
    ).toMatchObject({
      disposition: "deny",
      reason_code: "runtime_executable_path_untrusted",
    });
    expect(
      mapRuntimeToolResources(tool("Bash", {command: "/tmp/git status"}), context),
    ).toMatchObject({
      disposition: "deny",
      reason_code: "runtime_executable_path_untrusted",
    });
  });

  it("does not infer package scripts are read-only from their names", () => {
    for (const command of [
      "npm test",
      "npm run build",
      "pnpm typecheck",
      "yarn lint",
      "npx vitest run",
      "npm publish",
    ]) {
      expect(mapRuntimeToolResources(tool("Bash", {command}), context)).toMatchObject({
        disposition: "deny",
        reason_code: "runtime_package_script_untrusted",
      });
    }
    expect(mapRuntimeToolResources(tool("Bash", {command: "npm view agent-commons"}), context))
      .toEqual({disposition: "read_only", resources: []});
  });

  it("maps browser automation to one device-scoped exclusive profile", () => {
    expect(mapRuntimeToolResources(tool("mcp__browser__click", {id: 12}), context)).toEqual({
      disposition: "guarded",
      resources: [
        {
          resource_id: "browser-profile:sergio-mac/default",
          mode: "exclusive",
          ttl: "20m",
          reason: "runtime browser control",
        },
      ],
    });
  });

  it("fails closed for recognizable but unmapped external side effects", () => {
    for (const command of [
      "kubectl apply -f deploy.yaml",
      "ssh root@example.internal systemctl restart api",
      "alembic upgrade head",
      "curl -X POST https://example.internal/deploy",
      "echo secret > .env",
      "env rm -rf build",
      "find . -delete",
      "date -s 2030-01-01",
      "sort input.txt -o output.txt",
      "uniq input.txt output.txt",
      "awk 'BEGIN { system(\"rm -rf build\") }'",
      "sed --in-place s/old/new/ file.txt",
      "sed -e 'w leaked.txt' source.txt",
      "sed '1w leaked.txt' source.txt",
      "sed '1e touch leaked.txt' source.txt",
      "sed 's/old/new/' source.txt",
      "rg --pre ./transform pattern src",
      "rg --hostname-bin ./transform pattern src",
    ]) {
      expect(mapRuntimeToolResources(tool("Bash", {command}), context)).toMatchObject({
        disposition: "deny",
        reason_code: "runtime_side_effect_unmapped",
      });
    }
  });

  it("fails closed for dynamic MCP and unknown tools without an explicit mapping", () => {
    for (const name of ["payments__transfer", "mcp__payments__balance", "custom_lookup"]) {
      expect(mapRuntimeToolResources(tool(name, {amount: "100"}), context)).toMatchObject({
        disposition: "deny",
        reason_code: "runtime_side_effect_unmapped",
      });
    }
  });

  it("keeps bounded sed inspection read-only", () => {
    expect(
      mapRuntimeToolResources(
        tool("Bash", {command: "sed -n '1,80p' src/index.ts"}),
        context,
      ),
    ).toEqual({disposition: "read_only", resources: []});
    expect(
      mapRuntimeToolResources(
        tool("Bash", {command: "sed -n -e '1,40p' -e '80,120p' src/index.ts"}),
        context,
      ),
    ).toEqual({disposition: "read_only", resources: []});
  });

  it("rejects write-capable or executable options on read-oriented Git commands", () => {
    for (const command of [
      "git diff --output=shared.patch",
      "git diff --ext-diff",
      "git show --textconv HEAD:file",
      "git grep --open-files-in-pager='touch leaked' pattern",
      "git --paginate log -1",
      "git -c diff.external=./transform diff --ext-diff",
    ]) {
      expect(mapRuntimeToolResources(tool("Bash", {command}), context)).toMatchObject({
        disposition: "deny",
      });
    }
  });

  it("denies complex Git mutation shells that cannot be parsed safely", () => {
    expect(
      mapRuntimeToolResources(
        tool("Bash", {command: "git status && git push origin main"}),
        context,
      ),
    ).toMatchObject({
      disposition: "deny",
      reason_code: "runtime_side_effect_ambiguous",
    });
  });
});
