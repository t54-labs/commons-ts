import {existsSync, realpathSync} from "node:fs";
import {hostname as systemHostname} from "node:os";
import {basename, dirname, resolve} from "node:path";
import type {FilesystemBoard} from "../board/index.js";
import type {IdentityProfileStore} from "../config/index.js";
import {makeCommonsId, qualifyName, utcTimestamp} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import type {LocalAgentRecord, LocalStore, LocalTaskRecord} from "../storage/index.js";

export interface LocalCoordinatorSystem {
  cwd(): string;
  hostname(): string;
  pid(): number;
  now(): Date;
  makeId(prefix: CommonsIdPrefix): string;
}

export interface CreateLocalCoordinatorOptions {
  store: LocalStore;
  identity: IdentityProfileStore;
  board?: FilesystemBoard;
  version?: string;
  system?: LocalCoordinatorSystem;
}

export interface RegisterLocalAgentInput {
  runtime?: string;
  workspace?: string;
  name?: string;
  task?: string;
  runtimeVersion?: string;
}

export interface RegisterLocalAgentResult {
  agent_id: string;
  task_id: string | null;
  runtime: string;
  workspace: string;
  name: string;
  user_name: string;
  user_slug: string;
}

export interface LocalAgentHeartbeatResult {
  ok: true;
  agent_id: string;
  heartbeat_at: string;
}

export interface LocalAgentUnregisterResult {
  ok: true;
  agent_id: string;
  status: "offline";
}

export interface LocalCoordinator {
  registerAgent(input?: RegisterLocalAgentInput): RegisterLocalAgentResult;
  heartbeatAgent(agentId: string, status?: string): LocalAgentHeartbeatResult;
  unregisterAgent(agentId: string): LocalAgentUnregisterResult;
  listAgents(): LocalAgentRecord[];
  showAgent(agentId: string): LocalAgentRecord | null;
}

const defaultSystem: LocalCoordinatorSystem = {
  cwd: () => process.cwd(),
  hostname: systemHostname,
  pid: () => process.pid,
  now: () => new Date(),
  makeId: (prefix) => makeCommonsId(prefix),
};

function canonicalWorkspace(value: string): string {
  const absolute = resolve(value);
  try {
    return realpathSync.native(absolute);
  } catch {
    return absolute;
  }
}

function inferRepository(workspace: string): string | null {
  let current = workspace;
  while (true) {
    if (existsSync(resolve(current, ".git"))) return current;
    const parent = dirname(current);
    if (parent === current) return null;
    current = parent;
  }
}

export function createLocalCoordinator(options: CreateLocalCoordinatorOptions): LocalCoordinator {
  const system = options.system ?? defaultSystem;
  const version = options.version ?? "0.5.0-alpha.0";

  function publishMutation(mutation: ReturnType<LocalStore["heartbeatAgent"]>): void {
    if (!options.board) return;
    options.board.publishAuditEvent({...mutation.audit});
    options.board.publishAgent({...mutation.agent});
    if (mutation.task) options.board.publishTask({...mutation.task});
    options.board.publishStatus({...options.store.currentStatus(version)});
  }

  return {
    registerAgent: (input = {}) => {
      const profile = options.identity.require();
      const runtime = input.runtime ?? "custom";
      const workspace = canonicalWorkspace(input.workspace ?? system.cwd());
      const workspaceLabel = basename(workspace);
      const name = qualifyName(profile, input.name || `${runtime}-${workspaceLabel}`);
      const agentId = system.makeId("agent");
      const taskId = input.task ? system.makeId("task") : null;
      const registeredAt = utcTimestamp(system.now);
      const agent: LocalAgentRecord = {
        agent_id: agentId,
        name,
        runtime,
        runtime_version: input.runtimeVersion ?? null,
        host: system.hostname(),
        pid: system.pid(),
        workspace,
        repo: inferRepository(workspace),
        branch: null,
        task_id: taskId,
        capabilities: "[]",
        status: "online",
        registered_at: registeredAt,
        heartbeat_at: registeredAt,
        stale_after_seconds: 90,
      };
      const task: LocalTaskRecord | undefined = input.task
        ? {
            task_id: taskId ?? "",
            title: input.task,
            status: "claimed",
            owner_agent_id: agentId,
            summary: null,
            created_at: registeredAt,
            updated_at: registeredAt,
          }
        : undefined;
      const mutation = options.store.registerAgent({
        agent,
        ...(task === undefined ? {} : {task}),
        audit_created_at: utcTimestamp(system.now),
      });
      publishMutation(mutation);
      return {
        agent_id: agentId,
        task_id: taskId,
        runtime,
        workspace,
        name,
        user_name: profile.name,
        user_slug: profile.slug,
      };
    },
    heartbeatAgent: (agentId, status) => {
      const heartbeatAt = utcTimestamp(system.now);
      const mutation = options.store.heartbeatAgent(
        agentId,
        status,
        heartbeatAt,
        utcTimestamp(system.now),
      );
      publishMutation(mutation);
      return {ok: true, agent_id: agentId, heartbeat_at: heartbeatAt};
    },
    unregisterAgent: (agentId) => {
      const mutation = options.store.unregisterAgent(
        agentId,
        utcTimestamp(system.now),
        utcTimestamp(system.now),
      );
      publishMutation(mutation);
      return {ok: true, agent_id: agentId, status: "offline"};
    },
    listAgents: () => options.store.listAgents(),
    showAgent: (agentId) => options.store.findAgent(agentId),
  };
}
