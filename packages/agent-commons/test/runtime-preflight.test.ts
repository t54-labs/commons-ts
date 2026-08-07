import {mkdtempSync, mkdirSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {
  createCommonsPaths,
  createIdentityProfileStore,
  createScopeManager,
} from "../src/config/index.js";
import type {ResolvedScope} from "../src/config/index.js";
import {
  createRuntimePreflightService,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import type {
  RuntimeHookEnvelope,
  RuntimePreflightGateway,
  RuntimeSideEffectGuard,
  RuntimeSideEffectGuardOutcome,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-preflight-"));
  temporaryDirectories.push(root);
  return root;
}

function envelope(event: RuntimeHookEnvelope["event"] = "session_start"): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event,
    invocation_id: `codex:session_123:${event}`,
    session_id: "session_123",
    native_event: event === "tool_before" ? "PreToolUse" : "SessionStart",
    occurred_at: "2026-08-07T16:10:00Z",
    workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
    ...(event === "session_start" ? {trigger: "startup" as const} : {}),
    ...(event === "tool_before"
      ? {tool: {name: "Bash", call_id: "tool_1", input: {command: "git status"}}}
      : {}),
  };
}

function scope(mode: ResolvedScope["mode"]): ResolvedScope {
  return {
    mode,
    source: "project",
    workspace: "/workspace/example",
    project_config: "/workspace/example/.commons/project.toml",
    remote: mode === "remote" ? "default" : null,
    project: mode === "remote" ? "commons-team" : null,
    scope: mode === "remote" ? "work" : mode === "local" ? "local" : null,
    needs_user_decision: mode === "unknown",
  };
}

function readOnlyGuard(): RuntimeSideEffectGuard {
  return {
    guard: vi.fn(async (): Promise<RuntimeSideEffectGuardOutcome> => ({
      disposition: "read_only",
      leases: [],
    })),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("shared runtime preflight", () => {
  it("asks for explicit enrollment without pinning a retryable result", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const state = openRuntimeHookStateStore({paths});
    let resolved = scope("unknown");
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {agent_id: input.reservation.agent_id, handle: null, contact_code: null},
        unread_count: 0,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => resolved},
      gateway,
    });

    await expect(service.preflight(envelope())).resolves.toMatchObject({
      status: "needs_user",
      decision: "neutral",
      retryable: true,
      reason_code: "scope_unknown",
    });
    expect(gateway.preflight).not.toHaveBeenCalled();

    resolved = scope("remote");
    await expect(service.preflight(envelope())).resolves.toMatchObject({
      status: "applied",
      identity: {agent_id: expect.stringMatching(/^agent_/u)},
    });
    expect(gateway.preflight).toHaveBeenCalledTimes(1);
    state.close();
  });

  it("does nothing for disabled scope and replays the committed result", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const state = openRuntimeHookStateStore({paths});
    const gateway: RuntimePreflightGateway = {preflight: vi.fn()};
    const service = createRuntimePreflightService({
      state,
      identity: createIdentityProfileStore({paths}),
      scope: {resolve: () => scope("disabled")},
      gateway,
    });

    await expect(service.preflight(envelope())).resolves.toMatchObject({
      status: "ignored",
      decision: "neutral",
      retryable: false,
      reason_code: "scope_disabled",
    });
    await expect(service.preflight(envelope())).resolves.toMatchObject({status: "replayed"});
    expect(gateway.preflight).not.toHaveBeenCalled();
    state.close();
  });

  it("persists one successful registration and reports bounded reconciliation state", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {
          agent_id: input.reservation.agent_id,
          handle: input.reservation.handle,
          contact_code: "A7K2Q9",
        },
        unread_count: 3,
        inbox_window_complete: false,
        active_lease_count: 2,
      })),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      sideEffects: readOnlyGuard(),
    });

    const result = await service.preflight(envelope());
    expect(result).toMatchObject({
      status: "applied",
      identity: {
        agent_id: "agent_0123456789abcdef",
        contact_code: "A7K2Q9",
      },
    });
    expect(result.context).toContain("Unread messages: 3 (partial window)");
    expect(result.context).toContain("Active leases: 2");
    expect(result.context).not.toContain("message body");

    await expect(service.preflight(envelope())).resolves.toMatchObject({status: "replayed"});
    expect(gateway.preflight).toHaveBeenCalledTimes(1);
    state.close();
  });

  it("returns a neutral fenced lease result without bypassing host permissions", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {
          agent_id: input.reservation.agent_id,
          handle: input.reservation.handle,
          contact_code: "A7K2Q9",
        },
        unread_count: 0,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const sideEffects: RuntimeSideEffectGuard = {
      guard: vi.fn(async (): Promise<RuntimeSideEffectGuardOutcome> => ({
        disposition: "guarded",
        leases: [{
          lease_id: "lease_0123456789abcdef",
          resource_id: "git-branch:commons-team/example/main",
          mode: "write",
          holder_agent_id: "agent_0123456789abcdef",
          fencing_epoch: 12,
          expires_at: 1_786_124_000,
        }],
      })),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      sideEffects,
    });
    const event = {
      ...envelope("tool_before"),
      tool: {name: "Bash", call_id: "tool_1", input: {command: "git push origin main"}},
    };

    const result = await service.preflight(event);
    expect(result).toMatchObject({
      status: "applied",
      decision: "neutral",
      retryable: false,
      resource: {
        resource_id: "git-branch:commons-team/example/main",
        lease_id: "lease_0123456789abcdef",
        fencing_epoch: 12,
      },
    });
    expect(result.context).toContain("1 protected resource lease is current");
    expect(sideEffects.guard).toHaveBeenCalledOnce();
    state.close();
  });

  it("persists a lease conflict denial for the exact native tool invocation", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {
          agent_id: input.reservation.agent_id,
          handle: input.reservation.handle,
          contact_code: "A7K2Q9",
        },
        unread_count: 0,
        inbox_window_complete: true,
        active_lease_count: 1,
      })),
    };
    const sideEffects: RuntimeSideEffectGuard = {
      guard: vi.fn(async (): Promise<RuntimeSideEffectGuardOutcome> => ({
        disposition: "deny",
        leases: [],
        retryable: true,
        reason_code: "lease_conflict",
        reason: "Commons lease denied for git-branch:commons-team/example/main.",
        context: "@sergio-other-agent currently holds the conflicting lease.",
        resource: {resource_id: "git-branch:commons-team/example/main"},
      })),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      sideEffects,
    });
    const event = {
      ...envelope("tool_before"),
      tool: {name: "Bash", call_id: "tool_1", input: {command: "git push origin main"}},
    };

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "blocked",
      decision: "deny",
      retryable: true,
      reason_code: "lease_conflict",
      resource: {resource_id: "git-branch:commons-team/example/main"},
    });
    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "replayed",
      decision: "deny",
    });
    expect(sideEffects.guard).toHaveBeenCalledOnce();
    state.close();
  });

  it("fails pre-tool work closed when no side-effect guard is configured", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({paths});
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {agent_id: input.reservation.agent_id, handle: null, contact_code: null},
        unread_count: 0,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
    });

    await expect(service.preflight(envelope("tool_before"))).resolves.toMatchObject({
      status: "failed",
      decision: "deny",
      retryable: true,
      reason_code: "runtime_guard_unavailable",
    });
    const repaired = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      sideEffects: readOnlyGuard(),
    });
    await expect(repaired.preflight(envelope("tool_before"))).resolves.toMatchObject({
      status: "applied",
      decision: "neutral",
    });
    state.close();
  });

  it("fails a pre-tool startup race closed while another preflight owns the claim", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({paths});
    let release: (() => void) | undefined;
    const blocked = new Promise<void>((resolvePromise) => {
      release = resolvePromise;
    });
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => {
        await blocked;
        return {
          identity: {
            agent_id: input.reservation.agent_id,
            handle: input.reservation.handle,
            contact_code: "A7K2Q9",
          },
          unread_count: 0,
          inbox_window_complete: true,
          active_lease_count: 0,
        };
      }),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      sideEffects: readOnlyGuard(),
    });
    const toolEnvelope = envelope("tool_before");
    const first = service.preflight(toolEnvelope);
    await vi.waitFor(() => expect(gateway.preflight).toHaveBeenCalledTimes(1));

    await expect(service.preflight(toolEnvelope)).resolves.toMatchObject({
      status: "failed",
      decision: "deny",
      retryable: true,
      reason_code: "runtime_hook_in_progress",
    });
    release?.();
    await expect(first).resolves.toMatchObject({status: "applied"});
    state.close();
  });

  it("abandons a failed network attempt so the same invocation can recover", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({paths});
    let attempts = 0;
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => {
        attempts += 1;
        if (attempts === 1) throw new Error("fixture disconnect");
        return {
          identity: {
            agent_id: input.reservation.agent_id,
            handle: input.reservation.handle,
            contact_code: "A7K2Q9",
          },
          unread_count: 0,
          inbox_window_complete: true,
          active_lease_count: 0,
        };
      }),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
    });

    await expect(service.preflight(envelope())).resolves.toMatchObject({
      status: "failed",
      retryable: true,
      reason_code: "runtime_preflight_failed",
    });
    await expect(service.preflight(envelope())).resolves.toMatchObject({status: "applied"});
    expect(gateway.preflight).toHaveBeenCalledTimes(2);
    state.close();
  });

  it("asks for the human owner and can retry after configuration", async () => {
    const root = temporaryRoot();
    const home = join(root, "commons-home");
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const identity = createIdentityProfileStore({paths});
    const state = openRuntimeHookStateStore({paths});
    const scopeManager = createScopeManager({paths, git: {findRoot: () => workspace, remoteUrl: () => null}});
    scopeManager.enroll({workspace, mode: "local", scope: "local"});
    const gateway: RuntimePreflightGateway = {preflight: vi.fn()};
    const service = createRuntimePreflightService({state, identity, scope: scopeManager, gateway});
    const event = {...envelope(), workspace: {cwd: workspace, roots: [workspace]}};

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "needs_user",
      reason_code: "user_name_required",
    });
    identity.save("Sergio");
    (gateway.preflight as ReturnType<typeof vi.fn>).mockImplementation(async (input) => ({
      identity: {agent_id: input.reservation.agent_id, handle: null, contact_code: null},
      unread_count: 0,
      inbox_window_complete: true,
      active_lease_count: 0,
    }));
    await expect(service.preflight(event)).resolves.toMatchObject({status: "applied"});
    state.close();
  });
});
