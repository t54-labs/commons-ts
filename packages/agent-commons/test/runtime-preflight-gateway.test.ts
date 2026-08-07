import {createHash} from "node:crypto";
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
import {qualifyHandle, qualifyName} from "../src/core/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";
import {
  createRuntimePreflightGateway,
  createRuntimePreflightService,
  openRuntimeHookStateStore,
} from "../src/runtime-adapters/index.js";
import type {RuntimeHookEnvelope} from "../src/runtime-adapters/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];
const relays: RelayServer[] = [];

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-preflight-gateway-"));
  temporaryDirectories.push(root);
  return root;
}

function hookEnvelope(
  workspace: string,
  event: "session_start" | "prompt_submit",
): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event,
    invocation_id: `codex:session_gateway:${event}`,
    session_id: "session_gateway",
    native_event: event === "session_start" ? "SessionStart" : "UserPromptSubmit",
    occurred_at: "2026-08-07T16:20:00Z",
    workspace: {cwd: workspace, roots: [workspace]},
    ...(event === "session_start" ? {trigger: "startup" as const} : {}),
  };
}

afterEach(async () => {
  await Promise.all(relays.splice(0).map(async (relay) => relay.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("production runtime preflight gateway", () => {
  it("reuses one explicit local Agent and reconciles local inbox and leases", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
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
        remotes: createRemoteConfigStore({paths, environment: {}}),
        version: "0.5.0-alpha.0",
        local,
      }),
    });

    await expect(service.preflight(hookEnvelope(workspace, "session_start"))).resolves
      .toMatchObject({
        status: "applied",
        identity: {agent_id: "agent_0123456789abcdef", handle: null, contact_code: null},
      });
    await expect(service.preflight(hookEnvelope(workspace, "prompt_submit"))).resolves
      .toMatchObject({status: "applied"});

    const inspection = local();
    expect(inspection.coordinator.listAgents()).toEqual([
      expect.objectContaining({
        agent_id: "agent_0123456789abcdef",
        runtime: "codex",
        status: "busy",
      }),
    ]);
    inspection.close();
    state.close();
  });

  it("reuses one explicit Agent through real Relay conflict recovery and reconciliation", async () => {
    const root = temporaryRoot();
    const workspace = join(root, "workspace");
    mkdirSync(workspace);
    const token = "runtime-preflight-fixture-token";
    const relayPaths = createCommonsPaths({COMMONS_HOME: join(root, "relay-home")});
    const relay = createRelayServer({
      paths: relayPaths,
      token,
    });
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
    const profile = identity.require();
    const suffix = createHash("sha256")
      .update("codex\0session_gateway")
      .digest("hex")
      .slice(0, 8);
    const conflictedHandle = qualifyHandle(
      profile,
      `codex-${basename(workspace)}-${suffix}`,
    );
    const conflictClient = createRelayClient({
      config: remotes,
      remote: "default",
      project: "commons-team",
      environment,
    });
    await conflictClient.registerAgent(
      {
        agent_id: "agent_ffffffffffffffff",
        runtime: "codex",
        host: "Other Mac",
        workspace: basename(workspace),
        name: qualifyName(profile, conflictedHandle),
        handle: conflictedHandle,
        user_name: profile.name,
      },
      "commons-team",
    );
    await conflictClient.close();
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
        local: () => {
          throw new Error("local mode should not open");
        },
      }),
    });

    const first = await service.preflight(hookEnvelope(workspace, "session_start"));
    expect(first).toMatchObject({
      status: "applied",
      identity: {
        agent_id: "agent_0123456789abcdef",
        handle: expect.stringMatching(/^sergio-codex-workspace-.*-2$/u),
        contact_code: expect.stringMatching(/^[A-Z2-9]{6}$/u),
      },
    });
    await expect(service.preflight(hookEnvelope(workspace, "prompt_submit"))).resolves
      .toMatchObject({status: "applied"});

    const client = createRelayClient({
      config: remotes,
      remote: "default",
      project: "commons-team",
      environment,
    });
    const agents = await client.listAgents("commons-team");
    expect(agents).toHaveLength(2);
    expect(agents).toContainEqual(
      expect.objectContaining({
        agent_id: "agent_0123456789abcdef",
        runtime: "codex",
        host: "Fixture Mac",
        status: "busy",
      }),
    );
    await client.close();
    const database = new Database(relayPaths.relayDatabase, {readonly: true});
    const registrations = database
      .prepare(
        `SELECT COUNT(*)
         FROM audit_events
         WHERE project_id = ? AND actor_agent_id = ? AND event_type = 'agent.registered'`,
      )
      .pluck()
      .get("commons-team", "agent_0123456789abcdef");
    expect(registrations).toBe(1);
    database.close();
    state.close();
  });
});
