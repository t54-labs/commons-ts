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
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-side-effect-gateway-"));
  temporaryDirectories.push(root);
  return root;
}

function writeEnvelope(
  workspace: string,
  sessionId: string,
  callId: string,
): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event: "tool_before",
    invocation_id: `codex:${sessionId}:${callId}:before`,
    session_id: sessionId,
    turn_id: `turn_${sessionId}`,
    native_event: "PreToolUse",
    occurred_at: "2026-08-07T16:50:00Z",
    workspace: {cwd: workspace, roots: [workspace]},
    tool: {
      name: "Write",
      call_id: callId,
      input: {file_path: "src/index.ts", content: "export {};"},
    },
  };
}

function patchEnvelope(
  workspace: string,
  sessionId: string,
  callId: string,
): RuntimeHookEnvelope {
  const patch = [
    "*** Begin Patch",
    "*** Update File: src/index.ts",
    "@@",
    "-old",
    "+new",
    "*** Update File: src/a.ts",
    "@@",
    "-old",
    "+new",
    "*** End Patch",
  ].join("\n");
  return {
    ...writeEnvelope(workspace, sessionId, callId),
    tool: {name: "apply_patch", call_id: callId, input: {command: patch}},
  };
}

afterEach(async () => {
  await Promise.all(relays.splice(0).map(async (relay) => relay.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("production runtime side-effect gateway", () => {
  it("fences conflicting local sessions through the real coordinator and SQLite store", async () => {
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
    const resolvedWorkspace = scope.resolve(workspace).workspace;
    const local = () => {
      const store = openLocalStore({paths});
      return {
        coordinator: createLocalCoordinator({store, identity}),
        close: () => store.close(),
      };
    };
    const agentIds = [
      "agent_aaaaaaaaaaaaaaaa",
      "agent_bbbbbbbbbbbbbbbb",
      "agent_cccccccccccccccc",
    ];
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => agentIds.shift() ?? "agent_unexpected",
    });
    const preflightGateway = createRuntimePreflightGateway({
      environment: {},
      remotes: createRemoteConfigStore({paths, environment: {}}),
      version: "0.5.0-alpha.0",
      local,
    });
    const sideEffects = createRuntimeSideEffectGuard({
      state,
      gateway: createRuntimeSideEffectGateway({
        environment: {},
        remotes: createRemoteConfigStore({paths, environment: {}}),
        version: "0.5.0-alpha.0",
        local,
      }),
      mappingContext: async () => ({
        workspace_root: workspace,
        workspace_key: `local/${basename(workspace)}`,
        git_branch: null,
        device_key: "fixture-mac",
      }),
    });
    const service = createRuntimePreflightService({
      state,
      identity,
      scope,
      gateway: preflightGateway,
      sideEffects,
    });

    const first = await service.preflight(writeEnvelope(workspace, "session_a", "tool_a"));
    expect(first).toMatchObject({
      status: "applied",
      decision: "neutral",
      identity: {agent_id: "agent_aaaaaaaaaaaaaaaa"},
      resource: {
        resource_id: `path:local/${basename(workspace)}/src/index.ts`,
        fencing_epoch: 1,
      },
    });
    const second = await service.preflight(writeEnvelope(workspace, "session_b", "tool_b"));
    expect(second).toMatchObject({
      status: "blocked",
      decision: "deny",
      reason_code: "policy_denied",
      identity: {agent_id: "agent_bbbbbbbbbbbbbbbb"},
    });
    const partial = await service.preflight(patchEnvelope(workspace, "session_c", "tool_c"));
    expect(partial).toMatchObject({
      status: "blocked",
      decision: "deny",
      reason_code: "policy_denied",
      identity: {agent_id: "agent_cccccccccccccccc"},
      resource: {resource_id: `path:local/${basename(workspace)}/src/index.ts`},
    });

    const inspection = local();
    expect(inspection.coordinator.listLeases(true)).toEqual([
      expect.objectContaining({
        holder_agent_id: "agent_aaaaaaaaaaaaaaaa",
        fencing_epoch: 1,
        state: "active",
      }),
    ]);
    inspection.close();
    expect(state.listSessionLeases({
      runtime: "codex",
      session_id: "session_a",
      workspace: resolvedWorkspace,
    })).toHaveLength(1);
    expect(state.listSessionLeases({
      runtime: "codex",
      session_id: "session_b",
      workspace: resolvedWorkspace,
    })).toEqual([]);
    expect(state.listSessionLeases({
      runtime: "codex",
      session_id: "session_c",
      workspace: resolvedWorkspace,
    })).toEqual([]);
    state.close();
  });

  it("fences conflicting remote sessions through a real Relay HTTP process", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(join(workspace, "src"), {recursive: true});
    const token = "runtime-side-effect-fixture-token";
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
    const agentIds = ["agent_aaaaaaaaaaaaaaaa", "agent_bbbbbbbbbbbbbbbb"];
    const state = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => agentIds.shift() ?? "agent_unexpected",
    });
    const preflightGateway = createRuntimePreflightGateway({
      environment,
      remotes,
      version: "0.5.0-alpha.0",
      hostname: () => "Fixture Mac",
      local: () => {
        throw new Error("local mode should not open");
      },
    });
    const sideEffects = createRuntimeSideEffectGuard({
      state,
      gateway: createRuntimeSideEffectGateway({
        environment,
        remotes,
        version: "0.5.0-alpha.0",
        local: () => {
          throw new Error("local mode should not open");
        },
      }),
      mappingContext: async () => ({
        workspace_root: workspace,
        workspace_key: `commons-team/${basename(workspace)}`,
        git_branch: null,
        device_key: "fixture-mac",
      }),
    });
    const service = createRuntimePreflightService({
      state,
      identity,
      scope,
      gateway: preflightGateway,
      sideEffects,
    });

    const first = await service.preflight(writeEnvelope(workspace, "session_a", "tool_a"));
    expect(first).toMatchObject({
      status: "applied",
      decision: "neutral",
      identity: {agent_id: "agent_aaaaaaaaaaaaaaaa"},
      resource: {
        resource_id: `path:commons-team/${basename(workspace)}/src/index.ts`,
        fencing_epoch: 1,
      },
    });
    const second = await service.preflight(writeEnvelope(workspace, "session_b", "tool_b"));
    expect(second).toMatchObject({
      status: "blocked",
      decision: "deny",
      reason_code: "lease_conflict",
      identity: {agent_id: "agent_bbbbbbbbbbbbbbbb"},
    });

    const client = createRelayClient({
      config: remotes,
      remote: "default",
      project: "commons-team",
      environment,
    });
    expect(await client.listLeases(true, "commons-team")).toEqual([
      expect.objectContaining({
        holder_agent_id: "agent_aaaaaaaaaaaaaaaa",
        fencing_epoch: 1,
        state: "active",
      }),
    ]);
    await client.close();
    const database = new Database(relayPaths.relayDatabase, {readonly: true});
    expect(database.prepare(
      `SELECT event_type, COUNT(*) AS count
       FROM audit_events
       WHERE project_id = ? AND event_type IN ('lease.granted', 'lease.denied')
       GROUP BY event_type
       ORDER BY event_type`,
    ).all("commons-team")).toEqual([
      {event_type: "lease.denied", count: 1},
      {event_type: "lease.granted", count: 1},
    ]);
    database.close();
    state.close();
  });
});
