import Database from "better-sqlite3";
import {mkdtempSync, mkdirSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {basename, join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createRelayClient} from "../src/client/index.js";
import {
  createCommonsPaths,
  createIdentityProfileStore,
  createRemoteConfigStore,
  createScopeManager,
} from "../src/config/index.js";
import {createLocalCoordinator} from "../src/local/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";
import {
  createRuntimeLifecycleGateway,
  createRuntimeLifecycleService,
  createRuntimePreflightGateway,
  createRuntimePreflightService,
  createRuntimeSideEffectGateway,
  createRuntimeSideEffectGuard,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import type {RuntimeHookEnvelope} from "../src/runtime-adapters/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];
const relays: RelayServer[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-lifecycle-gateway-"));
  temporaryDirectories.push(root);
  return root;
}

function hookEnvelope(
  workspace: string,
  event: "tool_before" | "turn_stop" | "task_complete" | "session_end",
): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event,
    invocation_id: `codex:session_lifecycle:${event}`,
    session_id: "session_lifecycle",
    native_event: event,
    occurred_at: "2026-08-07T17:50:00Z",
    workspace: {cwd: workspace, roots: [workspace]},
    ...(event === "tool_before"
      ? {
          turn_id: "turn_lifecycle",
          tool: {
            name: "Write",
            call_id: "tool_lifecycle",
            input: {file_path: "src/index.ts", content: "export {};"},
          },
        }
      : {}),
  };
}

afterEach(async () => {
  await Promise.all(relays.splice(0).map(async (relay) => relay.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("production runtime lifecycle gateway", () => {
  it("keeps local turn ownership and releases it only at task completion", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "commons-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const scope = createScopeManager({
      paths,
      git: {findRoot: () => workspace, remoteUrl: () => null},
    });
    scope.enroll({workspace, mode: "local", scope: "local"});
    const local = () => {
      const store = openLocalStore({paths});
      return {
        coordinator: createLocalCoordinator({store, identity}),
        close: () => store.close(),
      };
    };
    const remotes = createRemoteConfigStore({paths, environment: {}});
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const service = createRuntimePreflightService({
      state,
      identity,
      scope,
      gateway: createRuntimePreflightGateway({
        environment: {},
        remotes,
        version: "0.5.0-alpha.0",
        local,
      }),
      sideEffects: createRuntimeSideEffectGuard({
        state,
        gateway: createRuntimeSideEffectGateway({
          environment: {},
          remotes,
          version: "0.5.0-alpha.0",
          local,
        }),
        mappingContext: async () => ({
          workspace_root: workspace,
          workspace_key: `local/${basename(workspace)}`,
          git_branch: null,
          device_key: "fixture-mac",
        }),
      }),
      lifecycle: createRuntimeLifecycleService({
        state,
        gateway: createRuntimeLifecycleGateway({
          environment: {},
          remotes,
          version: "0.5.0-alpha.0",
          local,
        }),
      }),
    });

    await expect(service.preflight(hookEnvelope(workspace, "tool_before"))).resolves
      .toMatchObject({status: "applied", resource: {fencing_epoch: 1}});
    await expect(service.preflight(hookEnvelope(workspace, "turn_stop"))).resolves
      .toMatchObject({status: "applied"});
    let inspection = local();
    expect(inspection.coordinator.listLeases(true)).toHaveLength(1);
    expect(inspection.coordinator.showAgent("agent_0123456789abcdef")).toMatchObject({
      status: "idle",
    });
    inspection.close();
    const localKey = {
      runtime: "codex" as const,
      session_id: "session_lifecycle",
      workspace: scope.resolve(workspace).workspace,
    };
    const [orphaned] = state.listSessionLeases(localKey);
    if (!orphaned) throw new Error("expected persisted local lifecycle lease");
    state.deleteSessionLease({...localKey, ...orphaned});
    expect(state.listSessionLeases(localKey)).toEqual([]);

    const completed = await service.preflight(hookEnvelope(workspace, "task_complete"));
    expect(completed).toMatchObject({status: "applied", decision: "neutral"});
    expect(completed.context).toContain("released 1 protected lease");
    expect(completed.context).toContain("Agent is offline");
    inspection = local();
    expect(inspection.coordinator.listLeases(true)).toEqual([]);
    expect(inspection.coordinator.showAgent("agent_0123456789abcdef")).toMatchObject({
      status: "offline",
    });
    inspection.close();
    expect(state.listSessionLeases(localKey)).toEqual([]);
    expect(state.sessionLifecycleState(localKey)).toBe("closed");
    state.close();
  });

  it("releases and offlines through a real Relay without fabricating a summary", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const token = "runtime-lifecycle-fixture-token";
    const relayPaths = createCommonsPaths({COMMONS_HOME: join(root, "relay-home")});
    const relay = createRelayServer({paths: relayPaths, token});
    relays.push(relay);
    const address = await relay.listen({host: "127.0.0.1", port: 0});

    const environment = {COMMONS_RELAY_TOKEN: token};
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "client-home")});
    const identity = createIdentityProfileStore({paths});
    identity.save("Sergio");
    const remotes = createRemoteConfigStore({paths, environment});
    remotes.add({name: "default", url: address.url, project: "commons-team"});
    const scope = createScopeManager({
      paths,
      git: {findRoot: () => workspace, remoteUrl: () => null},
    });
    scope.enroll({
      workspace,
      mode: "remote",
      remote: "default",
      project: "commons-team",
      scope: "work",
    });
    const noLocal = () => {
      throw new Error("local mode should not open");
    };
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const service = createRuntimePreflightService({
      state,
      identity,
      scope,
      gateway: createRuntimePreflightGateway({
        environment,
        remotes,
        version: "0.5.0-alpha.0",
        hostname: () => "Fixture Mac",
        local: noLocal,
      }),
      sideEffects: createRuntimeSideEffectGuard({
        state,
        gateway: createRuntimeSideEffectGateway({
          environment,
          remotes,
          version: "0.5.0-alpha.0",
          local: noLocal,
        }),
        mappingContext: async () => ({
          workspace_root: workspace,
          workspace_key: `commons-team/${basename(workspace)}`,
          git_branch: null,
          device_key: "fixture-mac",
        }),
      }),
      lifecycle: createRuntimeLifecycleService({
        state,
        gateway: createRuntimeLifecycleGateway({
          environment,
          remotes,
          version: "0.5.0-alpha.0",
          local: noLocal,
        }),
      }),
    });

    await expect(service.preflight(hookEnvelope(workspace, "tool_before"))).resolves
      .toMatchObject({status: "applied", resource: {fencing_epoch: 1}});
    const remoteKey = {
      runtime: "codex" as const,
      session_id: "session_lifecycle",
      workspace: scope.resolve(workspace).workspace,
    };
    const [orphaned] = state.listSessionLeases(remoteKey);
    if (!orphaned) throw new Error("expected persisted remote lifecycle lease");
    state.deleteSessionLease({...remoteKey, ...orphaned});
    expect(state.listSessionLeases(remoteKey)).toEqual([]);
    const ended = await service.preflight(hookEnvelope(workspace, "session_end"));
    expect(ended).toMatchObject({status: "applied", decision: "neutral"});
    expect(ended.context).toContain("released 1 protected lease");

    const client = createRelayClient({
      config: remotes,
      remote: "default",
      project: "commons-team",
      environment,
    });
    expect(await client.listLeases(true, "commons-team")).toEqual([]);
    expect(await client.listAgents("commons-team")).toContainEqual(
      expect.objectContaining({
        agent_id: "agent_0123456789abcdef",
        active: false,
        presence: "offline",
        status: "offline",
      }),
    );
    await client.close();
    const database = new Database(relayPaths.relayDatabase, {readonly: true});
    expect(database.prepare("SELECT COUNT(*) FROM messages").pluck().get()).toBe(0);
    expect(database.prepare(
      "SELECT COUNT(*) FROM audit_events WHERE event_type = 'lease.released'",
    ).pluck().get()).toBe(1);
    database.close();
    expect(state.listSessionLeases(remoteKey)).toEqual([]);
    expect(state.sessionLifecycleState(remoteKey)).toBe("closed");
    state.close();
  });
});
