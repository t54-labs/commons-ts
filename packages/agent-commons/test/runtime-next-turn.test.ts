import Database from "better-sqlite3";
import {mkdtempSync, mkdirSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {
  createRuntimeNextTurnService,
  type RuntimeHookEnvelope,
  type RuntimeSessionReservation,
} from "../src/runtime-adapters/index.js";
import {openRuntimeWakeStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function temporaryWorkspace(): {home: string; workspace: string} {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-next-turn-"));
  temporaryDirectories.push(root);
  const workspace = join(root, "workspace");
  mkdirSync(workspace, {recursive: true});
  return {home: join(root, "commons-home"), workspace};
}

function envelope(
  workspace: string,
  event: RuntimeHookEnvelope["event"] = "prompt_submit",
  runtime: RuntimeHookEnvelope["runtime"] = "codex",
): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime,
    event,
    invocation_id: `${runtime}:session_1:${event}`,
    session_id: "session_1",
    native_event: event,
    occurred_at: "2026-08-08T10:30:00Z",
    workspace: {cwd: workspace, roots: [workspace]},
    ...(event === "session_start" ? {trigger: "startup" as const} : {}),
    ...(event === "tool_before"
      ? {tool: {name: "Bash", call_id: "call_1", input: {command: "git status"}}}
      : {}),
  };
}

function reservation(
  workspace: string,
  overrides: Partial<RuntimeSessionReservation> = {},
): RuntimeSessionReservation {
  return {
    runtime: "codex",
    session_id: "session_1",
    workspace,
    mode: "remote",
    remote: "default",
    project: "fixture",
    user_slug: "sergio",
    handle: "sergio-codex-fixture",
    created: false,
    agent_id: "agent_reader",
    contact_code: "ABC123",
    lifecycle_state: "active",
    created_at: "2026-08-08T10:00:00Z",
    updated_at: "2026-08-08T10:00:00Z",
    ...overrides,
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("runtime next-turn delivery", () => {
  it("delivers one count-only notice and leaves Relay acknowledgement explicit", () => {
    const fixture = temporaryWorkspace();
    const paths = createCommonsPaths({COMMONS_HOME: fixture.home});
    const scope = {remote: "default", project: "fixture", subscriber: "subscriber_1"};
    const seed = openRuntimeWakeStore({paths});
    seed.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "next_turn",
      workspace: fixture.workspace,
    });
    seed.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 7,
      message_ids: ["msg_private_1", "msg_private_2"],
      window_complete: true,
    });
    seed.close();

    const service = createRuntimeNextTurnService({
      openStore: () => openRuntimeWakeStore({paths}),
    });
    const attention = service.claim({
      envelope: envelope(fixture.workspace),
      scope: {
        mode: "remote",
        workspace: fixture.workspace,
        remote: "default",
        project: "fixture",
      },
      reservation: reservation(fixture.workspace),
    });

    expect(attention).not.toBeNull();
    expect(attention).toMatchObject({notification_count: 2});
    expect(attention?.context).toContain("2 new durable coordination updates are waiting");
    expect(attention?.context).not.toContain("msg_private");
    expect(attention?.context).not.toContain("fixture");
    let inspected = openRuntimeWakeStore({paths});
    expect(inspected.listNotifications(scope).map((item) => item.state)).toEqual([
      "claimed",
      "claimed",
    ]);
    inspected.close();

    attention?.complete();
    attention?.complete();
    inspected = openRuntimeWakeStore({paths});
    expect(inspected.listNotifications(scope).map((item) => item.state)).toEqual([
      "delivered",
      "delivered",
    ]);
    inspected.close();
  });

  it("returns an abandoned notice to the durable pending queue", () => {
    const fixture = temporaryWorkspace();
    const paths = createCommonsPaths({COMMONS_HOME: fixture.home});
    const scope = {remote: "default", project: "fixture", subscriber: "subscriber_1"};
    const seed = openRuntimeWakeStore({paths});
    seed.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      workspace: fixture.workspace,
    });
    seed.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_private_1"],
      window_complete: true,
    });
    seed.close();

    const attention = createRuntimeNextTurnService({
      openStore: () => openRuntimeWakeStore({paths}),
    }).claim({
      envelope: envelope(fixture.workspace, "session_start"),
      scope: {
        mode: "remote",
        workspace: fixture.workspace,
        remote: "default",
        project: "fixture",
      },
      reservation: reservation(fixture.workspace),
    });
    attention?.retry("runtime_result_rejected");

    const inspected = openRuntimeWakeStore({paths});
    expect(inspected.listNotifications(scope)).toEqual([
      expect.objectContaining({
        message_id: "msg_private_1",
        state: "pending",
        last_error_code: "runtime_result_rejected",
        delivered_at: null,
      }),
    ]);
    inspected.close();
  });

  it("matches only the same Agent, runtime, remote, project, workspace, and mode", () => {
    const fixture = temporaryWorkspace();
    const paths = createCommonsPaths({COMMONS_HOME: fixture.home});
    const seed = openRuntimeWakeStore({paths});
    const targets = [
      {subscriber: "wrong-agent", agent_id: "agent_other", runtime: "codex" as const,
        workspace: fixture.workspace, mode: "next_turn" as const},
      {subscriber: "wrong-runtime", agent_id: "agent_reader", runtime: "cline" as const,
        workspace: fixture.workspace, mode: "next_turn" as const},
      {subscriber: "wrong-remote", agent_id: "agent_reader", runtime: "codex" as const,
        workspace: fixture.workspace, mode: "next_turn" as const, remote: "other"},
      {subscriber: "wrong-project", agent_id: "agent_reader", runtime: "codex" as const,
        workspace: fixture.workspace, mode: "next_turn" as const, project: "other"},
      {subscriber: "wrong-workspace", agent_id: "agent_reader", runtime: "codex" as const,
        workspace: join(fixture.workspace, "other"), mode: "next_turn" as const},
      {subscriber: "wrong-mode", agent_id: "agent_reader", runtime: "codex" as const,
        workspace: fixture.workspace, mode: "new_run" as const, executable: "/bin/echo"},
    ];
    for (const target of targets) {
      const scope = {
        remote: "remote" in target ? target.remote : "default",
        project: "project" in target ? target.project : "fixture",
        subscriber: target.subscriber,
      };
      seed.upsertTarget({...scope, ...target});
      seed.reconcileUnreadMessages({
        ...scope,
        agent_id: target.agent_id,
        event_id: 1,
        message_ids: [`msg_${target.subscriber}`],
        window_complete: true,
      });
    }
    seed.close();
    const service = createRuntimeNextTurnService({
      openStore: () => openRuntimeWakeStore({paths}),
    });
    const input = {
      envelope: envelope(fixture.workspace),
      scope: {
        mode: "remote" as const,
        workspace: fixture.workspace,
        remote: "default",
        project: "fixture",
      },
      reservation: reservation(fixture.workspace),
    };

    expect(service.claim(input)).toBeNull();
    expect(service.claim({...input, envelope: envelope(fixture.workspace, "tool_before")}))
      .toBeNull();
    expect(service.claim({...input, scope: {...input.scope, mode: "local"}})).toBeNull();

    const inspected = openRuntimeWakeStore({paths});
    for (const target of targets) {
      expect(inspected.listNotifications({
        remote: "remote" in target ? target.remote : "default",
        project: "project" in target ? target.project : "fixture",
        subscriber: target.subscriber,
      })).toEqual([expect.objectContaining({state: "pending"})]);
    }
    inspected.close();
  });

  it("settles every matching subscription while counting duplicate message ids once", () => {
    const fixture = temporaryWorkspace();
    const paths = createCommonsPaths({COMMONS_HOME: fixture.home});
    const seed = openRuntimeWakeStore({paths});
    for (const subscriber of ["subscriber_1", "subscriber_2"]) {
      const scope = {remote: "default", project: "fixture", subscriber};
      seed.upsertTarget({
        ...scope,
        agent_id: "agent_reader",
        runtime: "codex",
        workspace: fixture.workspace,
      });
      seed.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_reader",
        event_id: 1,
        message_ids: ["msg_shared"],
        window_complete: true,
      });
    }
    seed.close();

    const attention = createRuntimeNextTurnService({
      openStore: () => openRuntimeWakeStore({paths}),
    }).claim({
      envelope: envelope(fixture.workspace),
      scope: {
        mode: "remote",
        workspace: fixture.workspace,
        remote: "default",
        project: "fixture",
      },
      reservation: reservation(fixture.workspace),
    });
    expect(attention).toMatchObject({notification_count: 1});
    attention?.complete();

    const inspected = openRuntimeWakeStore({paths});
    for (const subscriber of ["subscriber_1", "subscriber_2"]) {
      expect(inspected.listNotifications({
        remote: "default",
        project: "fixture",
        subscriber,
      })).toEqual([expect.objectContaining({state: "delivered"})]);
    }
    inspected.close();
  });

  it("settles matching targets atomically within one SQLite lock deadline", () => {
    const fixture = temporaryWorkspace();
    const paths = createCommonsPaths({COMMONS_HOME: fixture.home});
    const subscribers = ["subscriber_1", "subscriber_2", "subscriber_3", "subscriber_4"];
    const seed = openRuntimeWakeStore({paths});
    for (const subscriber of subscribers) {
      const scope = {remote: "default", project: "fixture", subscriber};
      seed.upsertTarget({
        ...scope,
        agent_id: "agent_reader",
        runtime: "codex",
        workspace: fixture.workspace,
      });
      seed.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_reader",
        event_id: 1,
        message_ids: [`msg_${subscriber}`],
        window_complete: true,
      });
    }
    seed.close();
    const busyTimeoutMs = 100;
    const attention = createRuntimeNextTurnService({
      openStore: () => openRuntimeWakeStore({paths, busyTimeoutMs}),
    }).claim({
      envelope: envelope(fixture.workspace),
      scope: {
        mode: "remote",
        workspace: fixture.workspace,
        remote: "default",
        project: "fixture",
      },
      reservation: reservation(fixture.workspace),
    });
    expect(attention).toMatchObject({notification_count: 4});

    const blocker = new Database(paths.runtimeWakeDatabase);
    blocker.exec("BEGIN IMMEDIATE");
    const startedAt = Date.now();
    expect(() => attention?.complete()).toThrowError(expect.objectContaining({code: "SQLITE_BUSY"}));
    const elapsed = Date.now() - startedAt;
    blocker.exec("ROLLBACK");
    blocker.close();
    const schedulerOverheadBudgetMs = 900;
    expect(elapsed).toBeLessThan(busyTimeoutMs + schedulerOverheadBudgetMs);

    let inspected = openRuntimeWakeStore({paths});
    for (const subscriber of subscribers) {
      expect(inspected.listNotifications({
        remote: "default",
        project: "fixture",
        subscriber,
      })).toEqual([expect.objectContaining({state: "claimed"})]);
    }
    inspected.close();

    inspected = openRuntimeWakeStore({
      paths,
      now: () => new Date(Date.now() + 120_000),
    });
    for (const subscriber of subscribers) {
      expect(inspected.claimPending({
        remote: "default",
        project: "fixture",
        subscriber,
      })).not.toBeNull();
    }
    inspected.close();
  }, 5_000);
});
