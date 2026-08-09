import {mkdirSync, mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, beforeEach, describe, expect, it, vi} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {CommonsError, PolicyDenied} from "../src/contracts/index.js";
import {
  createRuntimeSideEffectGuard,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import type {
  EnrolledRuntimeScope,
  RuntimeHookEnvelope,
  RuntimeLeaseGatewaySession,
  RuntimeSessionReservation,
  RuntimeSideEffectGateway,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];
let workspaceRoot: string;

function temporaryHome(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-side-effect-"));
  temporaryDirectories.push(root);
  return root;
}

function toolEnvelope(
  name: string,
  input: Record<string, unknown>,
  invocationId = "codex:session_123:tool_123:before",
): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event: "tool_before",
    invocation_id: invocationId,
    session_id: "session_123",
    turn_id: "turn_123",
    native_event: "PreToolUse",
    occurred_at: "2026-08-07T16:40:00Z",
    workspace: {cwd: workspaceRoot, roots: [workspaceRoot]},
    tool: {name, call_id: "tool_123", input},
  };
}

function reserve(
  state: ReturnType<typeof openRuntimeHookStateStore>,
): RuntimeSessionReservation {
  return state.reserveSession({
    runtime: "codex",
    session_id: "session_123",
    workspace: workspaceRoot,
    mode: "remote",
    remote: "default",
    project: "commons-team",
    user_slug: "sergio",
    handle: "sergio-codex-example-1234",
  });
}

function remoteScope(): EnrolledRuntimeScope {
  return {
    mode: "remote",
    source: "project",
    workspace: workspaceRoot,
    project_config: join(workspaceRoot, ".commons", "project.toml"),
    remote: "default",
    project: "commons-team",
    scope: "work",
    needs_user_decision: false,
  };
}

function gatewaySession(overrides: Partial<RuntimeLeaseGatewaySession> = {}): RuntimeLeaseGatewaySession {
  return {
    listActive: vi.fn(async () => []),
    acquire: vi.fn(async (resource, holderAgentId) => ({
      lease_id: `lease_${resource.resource_id.endsWith("a.ts") ? "a" : "z"}`,
      resource_id: resource.resource_id,
      mode: resource.mode,
      holder_agent_id: holderAgentId,
      fencing_epoch: resource.resource_id.endsWith("a.ts") ? 1 : 2,
      expires_at: 1_000,
    })),
    renew: vi.fn(async () => 1_600),
    release: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
}

function guardOptions(
  state: ReturnType<typeof openRuntimeHookStateStore>,
  session: RuntimeLeaseGatewaySession,
  nowSeconds: () => number = () => 100,
) {
  const gateway: RuntimeSideEffectGateway = {open: vi.fn(async () => session)};
  return {
    guard: createRuntimeSideEffectGuard({
      state,
      gateway,
      mappingContext: async () => ({
        workspace_root: workspaceRoot,
        workspace_key: "commons-team/example",
        git_branch: "main",
        device_key: "fixture-mac",
      }),
      nowSeconds,
    }),
    gateway,
  };
}

beforeEach(() => {
  workspaceRoot = temporaryHome();
  mkdirSync(join(workspaceRoot, "src"), {recursive: true});
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("shared runtime side-effect guard", () => {
  it("acquires sorted fenced resources and persists every grant", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const session = gatewaySession();
    const {guard} = guardOptions(state, session);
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

    await expect(guard.guard({
      envelope: toolEnvelope("apply_patch", {command: patch}),
      scope: remoteScope(),
      reservation,
    })).resolves.toMatchObject({
      disposition: "guarded",
      leases: [
        {resource_id: "path:commons-team/example/src/a.ts", lease_id: "lease_a", fencing_epoch: 1},
        {resource_id: "path:commons-team/example/src/z.ts", lease_id: "lease_z", fencing_epoch: 2},
      ],
    });
    expect(session.acquire).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({resource_id: "path:commons-team/example/src/a.ts"}),
      reservation.agent_id,
    );
    expect(session.acquire).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({resource_id: "path:commons-team/example/src/z.ts"}),
      reservation.agent_id,
    );
    expect(state.listSessionLeases(reservation)).toHaveLength(2);
    expect(session.close).toHaveBeenCalledOnce();
    state.close();
  });

  it("reuses an owned lease and renews it only near expiry", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const grant = {
      lease_id: "lease_owned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 9,
      expires_at: 1_000,
    };
    state.saveSessionLease({...reservation, ...grant});
    let seconds = 100;
    const session = gatewaySession({listActive: vi.fn(async () => [grant])});
    const {guard} = guardOptions(state, session, () => seconds);
    const input = {
      envelope: toolEnvelope("Write", {file_path: "src/index.ts", content: "x"}),
      scope: remoteScope(),
      reservation,
    };

    await expect(guard.guard(input)).resolves.toMatchObject({
      disposition: "guarded",
      leases: [{lease_id: "lease_owned", expires_at: 1_000}],
    });
    expect(session.acquire).not.toHaveBeenCalled();
    expect(session.renew).not.toHaveBeenCalled();

    seconds = 700;
    await expect(guard.guard({
      ...input,
      envelope: toolEnvelope(
        "Write",
        {file_path: "src/index.ts", content: "y"},
        "codex:session_123:tool_456:before",
      ),
    })).resolves.toMatchObject({
      disposition: "guarded",
      leases: [{lease_id: "lease_owned", expires_at: 1_600}],
    });
    expect(session.renew).toHaveBeenCalledWith(grant, "15m");
    expect(state.listSessionLeases(reservation)[0]).toMatchObject({expires_at: 1_600});
    state.close();
  });

  it("recovers a same-holder grant that was acquired before state persistence", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const orphaned = {
      lease_id: "lease_orphaned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 11,
      expires_at: 1_000,
    };
    const session = gatewaySession({listActive: vi.fn(async () => [orphaned])});
    const {guard} = guardOptions(state, session);

    await expect(guard.guard({
      envelope: toolEnvelope("Write", {file_path: "src/index.ts", content: "x"}),
      scope: remoteScope(),
      reservation,
    })).resolves.toMatchObject({
      disposition: "guarded",
      leases: [{lease_id: "lease_orphaned", fencing_epoch: 11}],
    });
    expect(session.acquire).not.toHaveBeenCalled();
    expect(state.listSessionLeases(reservation)).toEqual([
      expect.objectContaining({lease_id: "lease_orphaned", fencing_epoch: 11}),
    ]);
    state.close();
  });

  it("preserves persisted fencing state when the active grant changes mode", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const persisted = {
      lease_id: "lease_owned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "exclusive" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 13,
      expires_at: 1_000,
    };
    state.saveSessionLease({...reservation, ...persisted});
    const session = gatewaySession({listActive: vi.fn(async () => [persisted])});
    const {guard} = guardOptions(state, session);

    await expect(guard.guard({
      envelope: toolEnvelope("Write", {file_path: "src/index.ts", content: "x"}),
      scope: remoteScope(),
      reservation,
    })).rejects.toMatchObject({code: "runtime_session_lease_conflict"});
    expect(session.acquire).not.toHaveBeenCalled();
    expect(state.listSessionLeases(reservation)).toEqual([
      expect.objectContaining({lease_id: "lease_owned", mode: "exclusive", fencing_epoch: 13}),
    ]);
    state.close();
  });

  it("rolls back newly acquired resources when a later lease conflicts", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const firstGrant = {
      lease_id: "lease_a",
      resource_id: "path:commons-team/example/src/a.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 4,
      expires_at: 1_000,
    };
    const session = gatewaySession({
      acquire: vi.fn(async (resource) => {
        if (resource.resource_id.endsWith("a.ts")) return firstGrant;
        throw new PolicyDenied("lease conflict", {
          resource_id: resource.resource_id,
          holder_agent_id: "agent_other",
          holder_lease_id: "lease_other",
          expires_at: 1_200,
        }, "lease_conflict");
      }),
    });
    const {guard} = guardOptions(state, session);
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/z.ts",
      "@@",
      "-old",
      "+new",
      "*** Update File: src/a.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");

    await expect(guard.guard({
      envelope: toolEnvelope("apply_patch", {command: patch}),
      scope: remoteScope(),
      reservation,
    })).resolves.toMatchObject({
      disposition: "deny",
      reason_code: "lease_conflict",
      retryable: true,
      resource: {resource_id: "path:commons-team/example/src/z.ts"},
    });
    expect(session.release).toHaveBeenCalledWith(firstGrant);
    expect(state.listSessionLeases(reservation)).toEqual([]);
    state.close();
  });

  it("rolls back earlier acquisitions when renewal of a later owned lease fails", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const owned = {
      lease_id: "lease_z",
      resource_id: "path:commons-team/example/src/z.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 8,
      expires_at: 200,
    };
    const acquired = {
      lease_id: "lease_a",
      resource_id: "path:commons-team/example/src/a.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 9,
      expires_at: 1_000,
    };
    state.saveSessionLease({...reservation, ...owned});
    const session = gatewaySession({
      listActive: vi.fn(async () => [owned]),
      acquire: vi.fn(async () => acquired),
      renew: vi.fn(async () => {
        throw new CommonsError("fixture renewal failed", {code: "fixture_renewal_failed"});
      }),
    });
    const {guard} = guardOptions(state, session);
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/z.ts",
      "@@",
      "-old",
      "+new",
      "*** Update File: src/a.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");

    await expect(guard.guard({
      envelope: toolEnvelope("apply_patch", {command: patch}),
      scope: remoteScope(),
      reservation,
    })).rejects.toMatchObject({code: "fixture_renewal_failed"});
    expect(session.release).toHaveBeenCalledWith(acquired);
    expect(state.listSessionLeases(reservation)).toEqual([
      expect.objectContaining({lease_id: "lease_z", fencing_epoch: 8}),
    ]);
    state.close();
  });

  it("rejects a finite renewal expiry that is no longer in the future", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const owned = {
      lease_id: "lease_owned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 17,
      expires_at: 200,
    };
    state.saveSessionLease({...reservation, ...owned});
    const session = gatewaySession({
      listActive: vi.fn(async () => [owned]),
      renew: vi.fn(async () => 90),
    });
    const {guard} = guardOptions(state, session, () => 100);

    await expect(guard.guard({
      envelope: toolEnvelope("Write", {file_path: "src/index.ts", content: "x"}),
      scope: remoteScope(),
      reservation,
    })).rejects.toMatchObject({code: "runtime_lease_invalid_response"});
    expect(session.release).not.toHaveBeenCalled();
    expect(state.listSessionLeases(reservation)).toEqual([
      expect.objectContaining({lease_id: "lease_owned", expires_at: 200}),
    ]);
    state.close();
  });

  it("retains rollback state and fails closed if a fenced release fails", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const firstGrant = {
      lease_id: "lease_a",
      resource_id: "path:commons-team/example/src/a.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 4,
      expires_at: 1_000,
    };
    const session = gatewaySession({
      acquire: vi.fn(async (resource) => {
        if (resource.resource_id.endsWith("a.ts")) return firstGrant;
        throw new PolicyDenied("lease conflict", {resource_id: resource.resource_id}, "lease_conflict");
      }),
      release: vi.fn(async () => {
        throw new CommonsError("fixture release failed", {code: "fixture_release_failed"});
      }),
    });
    const {guard} = guardOptions(state, session);
    const patch = [
      "*** Begin Patch",
      "*** Update File: src/z.ts",
      "@@",
      "-old",
      "+new",
      "*** Update File: src/a.ts",
      "@@",
      "-old",
      "+new",
      "*** End Patch",
    ].join("\n");

    await expect(guard.guard({
      envelope: toolEnvelope("apply_patch", {command: patch}),
      scope: remoteScope(),
      reservation,
    })).rejects.toMatchObject({code: "runtime_lease_rollback_failed"});
    expect(state.listSessionLeases(reservation)).toEqual([
      expect.objectContaining({lease_id: "lease_a", fencing_epoch: 4}),
    ]);
    state.close();
  });

  it("does not release a persisted grant after another process steals the invocation claim", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const acquired = {
      lease_id: "lease_owned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 15,
      expires_at: 1_000,
    };
    const session = gatewaySession({acquire: vi.fn(async () => acquired)});
    const {guard} = guardOptions(state, session);
    let keepAliveCalls = 0;

    await expect(guard.guard({
      envelope: toolEnvelope("Write", {file_path: "src/index.ts", content: "x"}),
      scope: remoteScope(),
      reservation,
      keepClaimAlive: () => {
        keepAliveCalls += 1;
        if (keepAliveCalls === 4) {
          throw new CommonsError("fixture claim stolen", {code: "runtime_hook_claim_lost"});
        }
      },
    })).rejects.toMatchObject({code: "runtime_hook_claim_lost"});
    expect(session.release).not.toHaveBeenCalled();
    expect(state.listSessionLeases(reservation)).toEqual([
      expect.objectContaining({lease_id: "lease_owned", fencing_epoch: 15}),
    ]);
    state.close();
  });

  it("rolls back an exact grant when cleanup starts before the grant is persisted", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const acquired = {
      lease_id: "lease_interrupted",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 16,
      expires_at: 1_000,
    };
    const session = gatewaySession({
      acquire: vi.fn(async () => {
        state.beginSessionCleanup(reservation);
        return acquired;
      }),
    });
    const {guard} = guardOptions(state, session);

    await expect(guard.guard({
      envelope: toolEnvelope("Write", {file_path: "src/index.ts", content: "x"}),
      scope: remoteScope(),
      reservation,
    })).rejects.toMatchObject({code: "runtime_session_not_active"});
    expect(session.release).toHaveBeenCalledWith(acquired);
    expect(state.listSessionLeases(reservation)).toEqual([]);
    expect(state.sessionLifecycleState(reservation)).toBe("cleaning");
    state.close();
  });

  it("never opens a lease session for read-only or explicitly delegated work", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const reservation = reserve(state);
    const session = gatewaySession();
    const {guard, gateway} = guardOptions(state, session);

    await expect(guard.guard({
      envelope: toolEnvelope("Read", {file_path: "src/index.ts"}),
      scope: remoteScope(),
      reservation,
    })).resolves.toEqual({disposition: "read_only", leases: []});
    await expect(guard.guard({
      envelope: toolEnvelope("Bash", {
        command:
          "commons git push --resource git-branch:commons-team/example/main --agent agent_123 -- git push origin main",
      }, "codex:session_123:tool_789:before"),
      scope: remoteScope(),
      reservation,
    })).resolves.toMatchObject({disposition: "delegated", leases: []});
    expect(gateway.open).not.toHaveBeenCalled();
    state.close();
  });
});
