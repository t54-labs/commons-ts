import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {CommonsError} from "../src/contracts/index.js";
import {
  createRuntimeLifecycleService,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import type {
  EnrolledRuntimeScope,
  RuntimeHookEnvelope,
  RuntimeLifecycleGateway,
  RuntimeLifecycleGatewaySession,
  RuntimeSessionReservation,
} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];

function temporaryHome(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-lifecycle-"));
  temporaryDirectories.push(root);
  return root;
}

function scope(): EnrolledRuntimeScope {
  return {
    mode: "remote",
    source: "project",
    workspace: "/workspace/example",
    project_config: "/workspace/example/.commons/project.toml",
    remote: "default",
    project: "commons-team",
    scope: "work",
    needs_user_decision: false,
  };
}

function envelope(event: RuntimeHookEnvelope["event"], invocation = event): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event,
    invocation_id: `codex:session_123:${invocation}`,
    session_id: "session_123",
    native_event: event,
    occurred_at: "2026-08-07T17:40:00Z",
    workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
  };
}

function reservation(
  state: ReturnType<typeof openRuntimeHookStateStore>,
): RuntimeSessionReservation {
  return state.reserveSession({
    runtime: "codex",
    session_id: "session_123",
    workspace: "/workspace/example",
    mode: "remote",
    remote: "default",
    project: "commons-team",
    user_slug: "sergio",
    handle: "sergio-codex-example-1234",
  });
}

function lifecycleSession(
  overrides: Partial<RuntimeLifecycleGatewaySession> = {},
): RuntimeLifecycleGatewaySession {
  return {
    finalInbox: vi.fn(async () => ({
      unread_count: 2,
      inbox_window_complete: true,
    })),
    listActive: vi.fn(async () => []),
    release: vi.fn(async () => undefined),
    idle: vi.fn(async () => undefined),
    offline: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    ...overrides,
  };
}

function lifecycle(
  state: ReturnType<typeof openRuntimeHookStateStore>,
  session: RuntimeLifecycleGatewaySession,
) {
  const gateway: RuntimeLifecycleGateway = {open: vi.fn(async () => session)};
  return {
    service: createRuntimeLifecycleService({state, gateway}),
    gateway,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("shared runtime lifecycle cleanup", () => {
  it("marks a turn idle without releasing task or session ownership", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    state.saveSessionLease({
      ...owner,
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_owned",
      mode: "write",
      holder_agent_id: owner.agent_id,
      fencing_epoch: 4,
      expires_at: 1_000,
    });
    const session = lifecycleSession();
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("turn_stop"),
      scope: scope(),
      reservation: owner,
    })).resolves.toEqual({disposition: "idle"});
    expect(session.idle).toHaveBeenCalledWith(owner.agent_id);
    expect(session.finalInbox).not.toHaveBeenCalled();
    expect(session.release).not.toHaveBeenCalled();
    expect(session.offline).not.toHaveBeenCalled();
    expect(state.listSessionLeases(owner)).toHaveLength(1);
    state.close();
  });

  it("reconciles inbox, releases every exact grant, and goes offline", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const leases = [
      {
        lease_id: "lease_a",
        resource_id: "path:commons-team/example/src/a.ts",
        mode: "write" as const,
        holder_agent_id: owner.agent_id,
        fencing_epoch: 4,
        expires_at: 1_000,
      },
      {
        lease_id: "lease_z",
        resource_id: "path:commons-team/example/src/z.ts",
        mode: "write" as const,
        holder_agent_id: owner.agent_id,
        fencing_epoch: 7,
        expires_at: 1_000,
      },
    ];
    for (const lease of leases) state.saveSessionLease({...owner, ...lease});
    const session = lifecycleSession({
      listActive: vi
        .fn()
        .mockResolvedValueOnce(leases)
        .mockResolvedValueOnce([]),
    });
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("task_complete"),
      scope: scope(),
      reservation: owner,
    })).resolves.toEqual({
      disposition: "cleaned",
      event: "task_complete",
      released_count: 2,
      reconciled_count: 0,
      unread_count: 2,
      inbox_window_complete: true,
    });
    expect(session.release).toHaveBeenNthCalledWith(1, leases[0]);
    expect(session.release).toHaveBeenNthCalledWith(2, leases[1]);
    expect(session.offline).toHaveBeenCalledWith(owner.agent_id);
    expect(state.listSessionLeases(owner)).toEqual([]);
    expect(state.sessionLifecycleState(owner)).toBe("closed");
    state.close();
  });

  it("releases an active same-Agent grant that was never persisted locally", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const orphan = {
      lease_id: "lease_orphan",
      resource_id: "path:commons-team/example/src/orphan.ts",
      mode: "write" as const,
      holder_agent_id: owner.agent_id,
      fencing_epoch: 11,
      expires_at: 1_000,
    };
    const session = lifecycleSession({
      listActive: vi
        .fn()
        .mockResolvedValueOnce([orphan])
        .mockResolvedValueOnce([]),
    });
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("runtime_crash"),
      scope: scope(),
      reservation: owner,
    })).resolves.toMatchObject({
      disposition: "cleaned",
      released_count: 1,
      reconciled_count: 0,
    });
    expect(session.release).toHaveBeenCalledWith(orphan);
    expect(session.offline).toHaveBeenCalledWith(owner.agent_id);
    expect(state.sessionLifecycleState(owner)).toBe("closed");
    state.close();
  });

  it("forgets an already inactive persisted grant without releasing it again", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    state.saveSessionLease({
      ...owner,
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_expired",
      mode: "write",
      holder_agent_id: owner.agent_id,
      fencing_epoch: 8,
      expires_at: 100,
    });
    const session = lifecycleSession({listActive: vi.fn(async () => [])});
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("session_end"),
      scope: scope(),
      reservation: owner,
    })).resolves.toMatchObject({
      disposition: "cleaned",
      released_count: 0,
      reconciled_count: 1,
    });
    expect(session.release).not.toHaveBeenCalled();
    expect(session.offline).toHaveBeenCalledOnce();
    expect(state.listSessionLeases(owner)).toEqual([]);
    state.close();
  });

  it("keeps mismatched fencing state and refuses to go offline", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const persisted = {
      lease_id: "lease_owned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: owner.agent_id,
      fencing_epoch: 8,
      expires_at: 1_000,
    };
    state.saveSessionLease({...owner, ...persisted});
    const session = lifecycleSession({
      listActive: vi.fn(async () => [{...persisted, fencing_epoch: 9}]),
    });
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("runtime_crash"),
      scope: scope(),
      reservation: owner,
    })).rejects.toMatchObject({code: "runtime_cleanup_incomplete"});
    expect(session.release).not.toHaveBeenCalled();
    expect(session.offline).not.toHaveBeenCalled();
    expect(state.listSessionLeases(owner)).toEqual([
      expect.objectContaining({lease_id: "lease_owned", fencing_epoch: 8}),
    ]);
    expect(state.sessionLifecycleState(owner)).toBe("cleaning");
    state.close();
  });

  it("continues releasing independent grants but keeps failed cleanup retryable", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const leases = [
      {
        lease_id: "lease_a",
        resource_id: "path:commons-team/example/src/a.ts",
        mode: "write" as const,
        holder_agent_id: owner.agent_id,
        fencing_epoch: 4,
        expires_at: 1_000,
      },
      {
        lease_id: "lease_z",
        resource_id: "path:commons-team/example/src/z.ts",
        mode: "write" as const,
        holder_agent_id: owner.agent_id,
        fencing_epoch: 7,
        expires_at: 1_000,
      },
    ];
    for (const lease of leases) state.saveSessionLease({...owner, ...lease});
    const session = lifecycleSession({
      listActive: vi.fn(async () => leases),
      release: vi.fn(async (lease) => {
        if (lease.lease_id === "lease_a") {
          throw new CommonsError("fixture release failed", {code: "fixture_release_failed"});
        }
      }),
    });
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("task_cancel"),
      scope: scope(),
      reservation: owner,
    })).rejects.toMatchObject({code: "runtime_cleanup_incomplete"});
    expect(session.release).toHaveBeenCalledTimes(2);
    expect(session.offline).not.toHaveBeenCalled();
    expect(state.listSessionLeases(owner)).toEqual([
      expect.objectContaining({lease_id: "lease_a", fencing_epoch: 4}),
    ]);
    expect(state.sessionLifecycleState(owner)).toBe("cleaning");
    state.close();
  });

  it("does not go offline when the final ownership check discovers a race", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const raced = {
      lease_id: "lease_raced",
      resource_id: "path:commons-team/example/src/raced.ts",
      mode: "write" as const,
      holder_agent_id: owner.agent_id,
      fencing_epoch: 12,
      expires_at: 1_000,
    };
    const session = lifecycleSession({
      listActive: vi
        .fn()
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([raced]),
    });
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("session_end"),
      scope: scope(),
      reservation: owner,
    })).rejects.toMatchObject({code: "runtime_cleanup_incomplete"});
    expect(session.release).not.toHaveBeenCalled();
    expect(session.offline).not.toHaveBeenCalled();
    expect(state.sessionLifecycleState(owner)).toBe("cleaning");
    state.close();
  });

  it("releases ownership and goes offline even when final inbox reconciliation fails", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const lease = {
      lease_id: "lease_owned",
      resource_id: "path:commons-team/example/src/index.ts",
      mode: "write" as const,
      holder_agent_id: owner.agent_id,
      fencing_epoch: 4,
      expires_at: 1_000,
    };
    state.saveSessionLease({...owner, ...lease});
    const session = lifecycleSession({
      finalInbox: vi.fn(async () => {
        throw new CommonsError("fixture inbox failed", {code: "fixture_inbox_failed"});
      }),
      listActive: vi
        .fn()
        .mockResolvedValueOnce([lease])
        .mockResolvedValueOnce([]),
    });
    const {service} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("session_end"),
      scope: scope(),
      reservation: owner,
    })).rejects.toMatchObject({code: "runtime_final_inbox_failed"});
    expect(session.release).toHaveBeenCalledWith(lease);
    expect(session.offline).toHaveBeenCalledWith(owner.agent_id);
    expect(state.listSessionLeases(owner)).toEqual([]);
    state.close();
  });

  it("does nothing for non-terminal lifecycle events", async () => {
    const state = openRuntimeHookStateStore({
      paths: createCommonsPaths({COMMONS_HOME: temporaryHome()}),
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const owner = reservation(state);
    const session = lifecycleSession();
    const {service, gateway} = lifecycle(state, session);

    await expect(service.transition({
      envelope: envelope("prompt_submit"),
      scope: scope(),
      reservation: owner,
    })).resolves.toEqual({disposition: "none"});
    expect(gateway.open).not.toHaveBeenCalled();
    state.close();
  });
});
