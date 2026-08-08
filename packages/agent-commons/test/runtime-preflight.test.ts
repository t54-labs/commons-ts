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
  createRuntimeLifecycleService,
  createRuntimePreflightService,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import type {
  RuntimeHookEnvelope,
  RuntimeLifecycleGatewaySession,
  RuntimeLifecycleOutcome,
  RuntimeLifecycleService,
  RuntimeNextTurnService,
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

function lifecycleOutcome(outcome: RuntimeLifecycleOutcome): RuntimeLifecycleService {
  return {transition: vi.fn(async () => outcome)};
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

  it("revalidates a neutral pre-tool result after disabled scope becomes enrolled", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    let resolved = scope("disabled");
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {agent_id: input.reservation.agent_id, handle: null, contact_code: null},
        unread_count: 0,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const sideEffects = readOnlyGuard();
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => resolved},
      gateway,
      sideEffects,
    });
    const event = envelope("tool_before");

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "ignored",
      decision: "neutral",
      reason_code: "scope_disabled",
    });
    expect(gateway.preflight).not.toHaveBeenCalled();
    expect(sideEffects.guard).not.toHaveBeenCalled();

    resolved = scope("local");
    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "applied",
      decision: "neutral",
      identity: {agent_id: "agent_0123456789abcdef"},
    });
    expect(gateway.preflight).toHaveBeenCalledOnce();
    expect(sideEffects.guard).toHaveBeenCalledOnce();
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
    let fencingEpoch = 11;
    const sideEffects: RuntimeSideEffectGuard = {
      guard: vi.fn(async (): Promise<RuntimeSideEffectGuardOutcome> => {
        fencingEpoch += 1;
        return {
          disposition: "guarded",
          leases: [{
            lease_id: "lease_0123456789abcdef",
            resource_id: "git-branch:commons-team/example/main",
            mode: "write",
            holder_agent_id: "agent_0123456789abcdef",
            fencing_epoch: fencingEpoch,
            expires_at: 1_786_124_000,
          }],
        };
      }),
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
    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "applied",
      decision: "neutral",
      resource: {
        lease_id: "lease_0123456789abcdef",
        fencing_epoch: 13,
      },
    });
    expect(sideEffects.guard).toHaveBeenCalledTimes(2);

    const key = {
      runtime: "codex" as const,
      session_id: "session_123",
      workspace: "/workspace/example",
    };
    state.beginSessionCleanup(key);
    state.completeSessionCleanup(key);
    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "failed",
      decision: "deny",
      reason_code: "runtime_session_not_active",
    });
    expect(sideEffects.guard).toHaveBeenCalledTimes(2);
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

  it("commits terminal cleanup once and reports the bounded final state", async () => {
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
        unread_count: 1,
        inbox_window_complete: false,
        active_lease_count: 2,
      })),
    };
    const lifecycle = lifecycleOutcome({
      disposition: "cleaned",
      event: "task_complete",
      released_count: 2,
      reconciled_count: 0,
      unread_count: 1,
      inbox_window_complete: false,
    });
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      lifecycle,
    });
    const event = envelope("task_complete");

    const first = await service.preflight(event);
    expect(first).toMatchObject({status: "applied", decision: "neutral", retryable: false});
    expect(first.context).toContain("released 2 protected leases");
    expect(first.context).toContain("1 unread message (partial window)");
    await expect(service.preflight(event)).resolves.toMatchObject({status: "replayed"});
    expect(lifecycle.transition).toHaveBeenCalledOnce();
    state.close();
  });

  it("keeps terminal cleanup retryable when the lifecycle adapter is unavailable", async () => {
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
    const event = envelope("session_end");
    const missing = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
    });

    await expect(missing.preflight(event)).resolves.toMatchObject({
      status: "failed",
      decision: "neutral",
      retryable: true,
      reason_code: "runtime_lifecycle_unavailable",
    });
    const repaired = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      lifecycle: lifecycleOutcome({
        disposition: "cleaned",
        event: "session_end",
        released_count: 0,
        reconciled_count: 0,
        unread_count: 0,
        inbox_window_complete: true,
      }),
    });
    await expect(repaired.preflight(event)).resolves.toMatchObject({status: "applied"});
    state.close();
  });

  it("serializes terminal cleanup against a concurrent pre-tool hook", async () => {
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
    let signalGuardEntered: () => void = () => undefined;
    let releaseGuard: () => void = () => undefined;
    const guardEntered = new Promise<void>((resolve) => {
      signalGuardEntered = resolve;
    });
    const guardBlocked = new Promise<void>((resolve) => {
      releaseGuard = resolve;
    });
    const sideEffects: RuntimeSideEffectGuard = {
      guard: vi.fn(async (): Promise<RuntimeSideEffectGuardOutcome> => {
        signalGuardEntered();
        await guardBlocked;
        return {disposition: "read_only", leases: []};
      }),
    };
    const lifecycleSession: RuntimeLifecycleGatewaySession = {
      finalInbox: vi.fn(async () => ({
        unread_count: 0,
        inbox_window_complete: true,
      })),
      listActive: vi.fn(async () => []),
      release: vi.fn(async () => undefined),
      idle: vi.fn(async () => undefined),
      offline: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      sideEffects,
      lifecycle: createRuntimeLifecycleService({
        state,
        gateway: {open: vi.fn(async () => lifecycleSession)},
      }),
    });
    const toolPromise = service.preflight(envelope("tool_before"));
    await guardEntered;
    await expect(service.preflight(envelope("session_end"))).resolves.toMatchObject({
      status: "failed",
      retryable: true,
      reason_code: "runtime_session_operation_in_progress",
    });
    releaseGuard();
    await expect(toolPromise).resolves.toMatchObject({status: "applied"});
    await expect(service.preflight(envelope("session_end"))).resolves.toMatchObject({
      status: "applied",
    });
    expect(state.sessionLifecycleState({
      runtime: "codex",
      session_id: "session_123",
      workspace: "/workspace/example",
    })).toBe("closed");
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

  it("commits one next-turn notice and replays it without claiming twice", async () => {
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
        unread_count: 2,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const complete = vi.fn();
    const retry = vi.fn();
    const nextTurn: RuntimeNextTurnService = {
      claim: vi.fn(() => ({
        notification_count: 2,
        context: "Commons attention: 2 durable updates are waiting.",
        complete,
        retry,
      })),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      nextTurn,
    });
    const event = envelope("prompt_submit");

    const first = await service.preflight(event);
    expect(first).toMatchObject({status: "applied", decision: "neutral"});
    expect(first.context).toContain("Commons attention: 2 durable updates are waiting.");
    expect(nextTurn.claim).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    expect(retry).not.toHaveBeenCalled();

    const replay = await service.preflight(event);
    expect(replay).toMatchObject({status: "replayed", decision: "neutral"});
    expect(replay.context).toContain("Commons attention: 2 durable updates are waiting.");
    expect(nextTurn.claim).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    state.close();
  });

  it.each([
    {event: "session_resume" as const, trigger: "resume" as const},
    {event: "session_start" as const, trigger: "compact" as const},
  ])("preserves next-turn attention while revalidating $trigger", async ({event, trigger}) => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    let unreadCount = 1;
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {
          agent_id: input.reservation.agent_id,
          handle: input.reservation.handle,
          contact_code: "A7K2Q9",
        },
        unread_count: unreadCount,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const complete = vi.fn();
    const nextTurn: RuntimeNextTurnService = {
      claim: vi.fn()
        .mockReturnValueOnce({
          notification_count: 1,
          context: "Commons attention: 1 new durable coordination update is waiting in this Agent's inbox. Use the installed Commons Skill to inspect and independently verify the updates before shared side effects.",
          complete,
          retry: vi.fn(),
        })
        .mockReturnValueOnce(null)
        .mockReturnValueOnce(null),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      nextTurn,
    });
    const nativeEvent = {
      ...envelope(event),
      invocation_id: `codex:session_123:${trigger}`,
      native_event: "SessionStart",
      trigger,
    };

    const first = await service.preflight(nativeEvent);
    expect(first).toMatchObject({
      status: "applied",
      context: expect.stringContaining("Commons attention: 1 new durable coordination update is waiting"),
    });
    unreadCount = 2;
    const revalidated = await service.preflight(nativeEvent);
    expect(revalidated).toMatchObject({
      status: "applied",
      context: expect.stringContaining("Unread messages: 2"),
    });
    expect(revalidated.context).toContain("Commons attention: 1 new durable coordination update is waiting");
    unreadCount = 0;
    const afterAcknowledgement = await service.preflight(nativeEvent);
    expect(afterAcknowledgement).toMatchObject({
      status: "applied",
      context: expect.stringContaining("Unread messages: 0"),
    });
    expect(afterAcknowledgement.context).not.toContain("Commons attention:");
    expect(gateway.preflight).toHaveBeenCalledTimes(3);
    expect(nextTurn.claim).toHaveBeenCalledTimes(3);
    expect(complete).toHaveBeenCalledOnce();
    state.close();
  });

  it("returns a claimed notice to the queue when the hook result cannot be committed", async () => {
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
        unread_count: 1,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const failedComplete = vi.fn();
    const failedRetry = vi.fn();
    const recoveredComplete = vi.fn();
    const recoveredRetry = vi.fn();
    const nextTurn: RuntimeNextTurnService = {
      claim: vi.fn()
        .mockReturnValueOnce({
          notification_count: 1,
          context: "x".repeat(8_192),
          complete: failedComplete,
          retry: failedRetry,
        })
        .mockReturnValueOnce({
          notification_count: 1,
          context: "Commons attention: one durable update is waiting.",
          complete: recoveredComplete,
          retry: recoveredRetry,
        }),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      nextTurn,
    });
    const event = envelope("prompt_submit");

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "failed",
      retryable: true,
      reason_code: "runtime_hook_result_invalid",
    });
    expect(failedRetry).toHaveBeenCalledWith("runtime_hook_result_invalid");
    expect(failedComplete).not.toHaveBeenCalled();

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "applied",
      context: expect.stringContaining("Commons attention: one durable update is waiting."),
    });
    expect(nextTurn.claim).toHaveBeenCalledTimes(2);
    expect(recoveredComplete).toHaveBeenCalledOnce();
    expect(recoveredRetry).not.toHaveBeenCalled();
    state.close();
  });

  it("keeps the committed hook result when durable notice settlement must recover later", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({paths});
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {
          agent_id: input.reservation.agent_id,
          handle: input.reservation.handle,
          contact_code: "A7K2Q9",
        },
        unread_count: 1,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const complete = vi.fn(() => {
      throw new Error("fixture settlement race");
    });
    const nextTurn: RuntimeNextTurnService = {
      claim: vi.fn(() => ({
        notification_count: 1,
        context: "Commons attention: one durable update is waiting.",
        complete,
        retry: vi.fn(),
      })),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      nextTurn,
    });
    const event = envelope("prompt_submit");

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "applied",
      context: expect.stringContaining("Commons attention: one durable update is waiting."),
    });
    await expect(service.preflight(event)).resolves.toMatchObject({status: "replayed"});
    expect(nextTurn.claim).toHaveBeenCalledOnce();
    expect(complete).toHaveBeenCalledOnce();
    state.close();
  });

  it("keeps a wake-store failure retryable without committing the invocation", async () => {
    const root = temporaryRoot();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const state = openRuntimeHookStateStore({paths});
    const gateway: RuntimePreflightGateway = {
      preflight: vi.fn(async (input) => ({
        identity: {
          agent_id: input.reservation.agent_id,
          handle: input.reservation.handle,
          contact_code: "A7K2Q9",
        },
        unread_count: 1,
        inbox_window_complete: true,
        active_lease_count: 0,
      })),
    };
    const nextTurn: RuntimeNextTurnService = {
      claim: vi.fn()
        .mockImplementationOnce(() => {
          throw new Error("fixture wake store lock");
        })
        .mockReturnValueOnce(null),
    };
    const service = createRuntimePreflightService({
      state,
      identity,
      scope: {resolve: () => scope("remote")},
      gateway,
      nextTurn,
    });
    const event = envelope("prompt_submit");

    await expect(service.preflight(event)).resolves.toMatchObject({
      status: "failed",
      retryable: true,
      reason_code: "runtime_preflight_failed",
    });
    await expect(service.preflight(event)).resolves.toMatchObject({status: "applied"});
    expect(gateway.preflight).toHaveBeenCalledTimes(2);
    expect(nextTurn.claim).toHaveBeenCalledTimes(2);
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
