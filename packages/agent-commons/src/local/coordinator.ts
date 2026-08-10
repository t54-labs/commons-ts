import {existsSync, realpathSync} from "node:fs";
import {hostname as systemHostname} from "node:os";
import {basename, dirname, resolve} from "node:path";
import type {FilesystemBoard} from "../board/index.js";
import type {IdentityProfileStore} from "../config/index.js";
import {CommonsError} from "../contracts/index.js";
import {
  canonicalLocalResourceId,
  makeCommonsId,
  qualifyName,
  utcTimestamp,
} from "../core/index.js";
import type {CommonsIdPrefix} from "../core/index.js";
import {normalizeRegisteredRuntime} from "../runtime/index.js";
import type {
  LocalArtifactAttachInput,
  LocalArtifactAttachResult,
  LocalArtifactMutation,
  LocalArtifactRecord,
  LocalAgentRecord,
  LocalAuditRecord,
  LocalAuditVerificationResult,
  LocalAuditEvent,
  LocalLeaseAcquireInput,
  LocalLeaseConflictView,
  LocalLeaseForceReleaseInput,
  LocalLeaseRecord,
  LocalLeaseReleaseInput,
  LocalLeaseRenewInput,
  LocalMessageAckMutation,
  LocalMessageArchive,
  LocalInboxOptions,
  LocalInboxResult,
  LocalMessageMutation,
  LocalMessageRecord,
  LocalMessageSendInput,
  LocalOperationFinishInput,
  LocalOperationRecord,
  LocalOperationStartInput,
  LocalPlanDiffResult,
  LocalPlanMutation,
  LocalPlanPublishInput,
  LocalPlanRecord,
  LocalResourceAliasRecord,
  LocalResourceRecord,
  LocalResourceView,
  LocalStore,
  LocalStatus,
  LocalTaskMutation,
  LocalTaskRecord,
  LocalTaskUpdateInput,
} from "../storage/index.js";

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
  agentId?: string;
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

export interface LocalLeaseAcquireResult {
  lease_id: string;
  resource_id: string;
  mode: LocalLeaseRecord["mode"];
  holder_agent_id: string | null;
  fencing_epoch: number;
  expires_at: number;
}

export interface LocalLeaseRenewResult {
  ok: true;
  lease_id: string;
  expires_at: number;
}

export interface LocalLeaseReleaseResult {
  ok: true;
  lease_id: string;
}

export interface LocalLeaseForceReleaseResult extends LocalLeaseReleaseResult {
  reason: string;
}

export interface LocalOperationStartResult {
  operation_id: string;
}

export interface LocalTaskCreateResult {
  task_id: string;
  title: string;
  status: "created";
}

export interface LocalPlanPublishResult {
  plan_id: string;
  task_id: string;
  version: number;
}

export interface LocalMessageSendResult {
  message_id: string;
  thread_id: string;
  redacted: boolean;
}

export interface LocalMessageAckResult {
  ok: true;
  message_id: string;
  agent_id?: string;
  acked_at?: string;
  newly_acked?: boolean;
}

export interface LocalBoardReconciliationResult {
  ok: true;
  board: string;
  cursor: number;
  pending_before: number;
  delivered: number;
  agents: number;
  tasks: number;
  plans: number;
  messages: number;
  leases: number;
  audit_events: number;
}

export interface LocalWatchOptions {
  once?: boolean;
  intervalMs?: number;
  reconciliationIntervalMs?: number;
  signal?: AbortSignal;
}

export interface LocalWatchSnapshot {
  cursor: number;
  reason: "event" | "periodic" | "startup";
  reconciliation: LocalBoardReconciliationResult;
  status: LocalStatus;
}

export interface LocalCoordinator {
  registerAgent(input?: RegisterLocalAgentInput): RegisterLocalAgentResult;
  heartbeatAgent(agentId: string, status?: string): LocalAgentHeartbeatResult;
  unregisterAgent(agentId: string): LocalAgentUnregisterResult;
  listAgents(): LocalAgentRecord[];
  showAgent(agentId: string): LocalAgentRecord | null;
  createTask(title: string, ownerAgentId?: string | null): LocalTaskCreateResult;
  updateTask(taskId: string, input?: LocalTaskUpdateInput): LocalTaskRecord;
  listTasks(): LocalTaskRecord[];
  showTask(taskId: string): LocalTaskRecord;
  publishPlan(input: LocalPlanPublishInput): LocalPlanPublishResult;
  showPlans(taskId: string): LocalPlanRecord[];
  diffPlans(taskId: string, fromVersion: number, toVersion: number): LocalPlanDiffResult;
  sendMessage(input: LocalMessageSendInput): LocalMessageSendResult;
  listMessages(agentId?: string | null): LocalMessageRecord[];
  fetchInbox(agentId?: string | null, options?: LocalInboxOptions): LocalInboxResult;
  readMessage(messageId: string): LocalMessageRecord;
  readMessageArchive(messageId: string): LocalMessageArchive;
  replyMessage(messageId: string, body: string, senderAgentId?: string | null): LocalMessageSendResult;
  ackMessage(messageId: string, agentId?: string | null): LocalMessageAckResult;
  publishContext(
    taskId: string,
    summary: string,
    senderAgentId?: string | null,
  ): LocalMessageSendResult;
  requestContext(
    recipientAgentId: string,
    taskId: string | null,
    reason: string,
    senderAgentId?: string | null,
  ): LocalMessageSendResult;
  showContext(taskId?: string | null): LocalMessageRecord[];
  attachArtifact(input: LocalArtifactAttachInput): LocalArtifactAttachResult;
  listArtifacts(taskId?: string | null): LocalArtifactRecord[];
  showArtifact(artifactId: string): LocalArtifactRecord;
  auditRecent(limit?: number): LocalAuditRecord[];
  auditTask(taskId: string, limit?: number): LocalAuditRecord[];
  auditResource(resourceId: string, limit?: number): LocalAuditRecord[];
  verifyAudit(): LocalAuditVerificationResult;
  exportTaskMarkdown(taskId: string): string;
  exportResourceMarkdown(resourceId: string): string;
  reconcileBoard(): LocalBoardReconciliationResult;
  watch(options?: LocalWatchOptions): AsyncIterable<LocalWatchSnapshot>;
  addResourceAlias(alias: string, canonicalResource: string): LocalResourceAliasRecord;
  listResources(): LocalResourceRecord[];
  showResource(resourceId: string): LocalResourceView;
  acquireLease(input: LocalLeaseAcquireInput): LocalLeaseAcquireResult;
  listLeases(activeOnly?: boolean): LocalLeaseRecord[];
  leaseConflicts(resourceId: string, mode?: string): LocalLeaseConflictView;
  renewLease(leaseId: string, input?: LocalLeaseRenewInput): LocalLeaseRenewResult;
  releaseLease(leaseId: string, input?: LocalLeaseReleaseInput): LocalLeaseReleaseResult;
  forceReleaseLease(
    leaseId: string,
    input: LocalLeaseForceReleaseInput,
  ): LocalLeaseForceReleaseResult;
  startOperation(input: LocalOperationStartInput): LocalOperationStartResult;
  finishOperation(operationId: string, input: LocalOperationFinishInput): LocalOperationRecord;
  status(): LocalStatus;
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
  const version = options.version ?? "0.5.0-alpha.1";

  function requireBoard(): FilesystemBoard {
    if (!options.board) {
      throw new CommonsError("filesystem Board is unavailable", {
        code: "board_unavailable",
        remediation: "Create the LocalCoordinator with a filesystem Board before reconciling.",
      });
    }
    return options.board;
  }

  function reconcileBoardState(): {
    result: LocalBoardReconciliationResult;
    status: LocalStatus;
  } {
    const board = requireBoard();
    const boardPath = board.path();
    options.store.listLeases(false);
    const {snapshot, delivered} = options.store.reconcileOutbox(version, (state) =>
      board.synchronize(state),
    );
    return {
      result: {
        ok: true,
        board: boardPath,
        cursor: snapshot.cursor,
        pending_before: snapshot.pendingCount,
        delivered,
        agents: snapshot.agents.length,
        tasks: snapshot.tasks.length,
        plans: snapshot.plans.length,
        messages: snapshot.messages.length,
        leases: snapshot.leases.length,
        audit_events: snapshot.auditEvents.length,
      },
      status: snapshot.status,
    };
  }

  function reconcileBoard(): LocalBoardReconciliationResult {
    return reconcileBoardState().result;
  }

  function publishMutation(): void {
    if (options.board) reconcileBoard();
  }

  function publishAgentMutation(mutation: ReturnType<LocalStore["heartbeatAgent"]>): void {
    void mutation;
    publishMutation();
  }

  function publishTaskMutation(mutation: LocalTaskMutation): void {
    void mutation;
    publishMutation();
  }

  function publishPlanMutation(mutation: LocalPlanMutation): void {
    void mutation;
    publishMutation();
  }

  function publishMessageMutation(mutation: LocalMessageMutation): void {
    void mutation;
    publishMutation();
  }

  function publishMessageAck(mutation: LocalMessageAckMutation): void {
    void mutation;
    publishMutation();
  }

  function sendCoordinatedMessage(input: LocalMessageSendInput): LocalMessageSendResult {
    const mutation = options.store.sendMessage(input);
    publishMessageMutation(mutation);
    return {
      message_id: mutation.message.message_id,
      thread_id: mutation.message.thread_id,
      redacted: mutation.redacted,
    };
  }

  function publishArtifactMutation(mutation: LocalArtifactMutation): void {
    void mutation;
    publishMutation();
  }

  function exportTaskMarkdown(taskId: string): string {
    const task = options.store.getTask(taskId);
    const plans = options.store.showPlans(taskId);
    const messages = options.store
      .listMessages()
      .filter((message) => message.task_id === taskId);
    const artifacts = options.store.listArtifacts(taskId);
    const events = options.store.auditTask(taskId, 200);
    const lines = [
      `# Commons Task Report: ${taskId}`,
      "",
      `- Title: ${task.title}`,
      `- Status: ${task.status}`,
      `- Owner: ${task.owner_agent_id ?? ""}`,
      `- Created: ${task.created_at}`,
      `- Updated: ${task.updated_at}`,
      "",
      "## Plans",
    ];
    if (plans.length > 0) {
      for (const plan of plans) {
        lines.push("", `### Version ${plan.version}`, "", plan.summary ?? "");
        if (plan.body) lines.push("", plan.body);
      }
    } else {
      lines.push("", "No plans.");
    }
    lines.push("", "## Messages");
    if (messages.length > 0) {
      for (const message of messages) {
        lines.push(
          "",
          `- \`${message.message_id}\` ${message.sender_agent_id ?? "unknown"} -> ${message.recipient_agent_id ?? "broadcast"}: ${message.body}`,
        );
      }
    } else {
      lines.push("", "No messages.");
    }
    lines.push("", "## Artifacts");
    if (artifacts.length > 0) {
      for (const artifact of artifacts) {
        lines.push(
          "",
          `- \`${artifact.artifact_id}\` ${artifact.artifact_type} ${artifact.stored_path ?? ""}`,
        );
      }
    } else {
      lines.push("", "No artifacts.");
    }
    lines.push("", "## Audit");
    for (const event of events.toReversed()) {
      lines.push(`- ${event.event_id} ${event.event_type} ${event.created_at}`);
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  function exportResourceMarkdown(resourceId: string): string {
    const canonical = canonicalLocalResourceId(resourceId);
    const leases = options.store
      .listLeases(false)
      .filter((lease) => canonicalLocalResourceId(lease.resource_id) === canonical);
    const events = options.store.auditResource(resourceId, 200);
    const lines = [`# Commons Resource Report: ${resourceId}`, "", "## Leases"];
    if (leases.length > 0) {
      for (const lease of leases) {
        lines.push(
          `- \`${lease.lease_id}\` ${lease.mode} ${lease.state} holder=${lease.holder_agent_id ?? ""} epoch=${lease.fencing_epoch}`,
        );
      }
    } else {
      lines.push("No leases.");
    }
    lines.push("", "## Audit");
    for (const event of events.toReversed()) {
      lines.push(`- ${event.event_id} ${event.event_type} ${event.created_at}`);
    }
    return `${lines.join("\n").trimEnd()}\n`;
  }

  function publishCoordination(
    audits: readonly LocalAuditEvent[],
    leases: readonly LocalLeaseRecord[] = [],
  ): void {
    void audits;
    void leases;
    publishMutation();
  }

  function watchDelay(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise((resolveDelay) => {
      const timer = setTimeout(done, milliseconds);
      function done(): void {
        clearTimeout(timer);
        signal?.removeEventListener("abort", done);
        resolveDelay();
      }
      signal?.addEventListener("abort", done, {once: true});
    });
  }

  function watchInterval(value: number | undefined, fallback: number, name: string): number {
    const interval = value ?? fallback;
    if (!Number.isFinite(interval) || interval <= 0) {
      throw new CommonsError(`${name} must be a positive number`, {
        code: "invalid_watch_interval",
        details: {[name]: interval},
      });
    }
    return interval;
  }

  async function* watchLocal(
    watchOptions: LocalWatchOptions = {},
  ): AsyncGenerator<LocalWatchSnapshot> {
    const intervalMs = watchInterval(watchOptions.intervalMs, 2_000, "interval_ms");
    const reconciliationIntervalMs = watchInterval(
      watchOptions.reconciliationIntervalMs,
      30_000,
      "reconciliation_interval_ms",
    );
    let cursor = -1;
    let lastReconciliation = 0;
    let first = true;
    while (!watchOptions.signal?.aborted) {
      const now = Date.now();
      const outbox = options.store.outboxState();
      const reason = first
        ? "startup"
        : outbox.latest_event_id !== cursor || outbox.pending_count > 0
          ? "event"
          : now - lastReconciliation >= reconciliationIntervalMs
            ? "periodic"
            : null;
      if (reason) {
        const reconciled = reconcileBoardState();
        cursor = reconciled.result.cursor;
        lastReconciliation = Date.now();
        first = false;
        yield {
          cursor,
          reason,
          reconciliation: reconciled.result,
          status: reconciled.status,
        };
        if (watchOptions.once || watchOptions.signal?.aborted) return;
      }
      await watchDelay(intervalMs, watchOptions.signal);
    }
  }

  return {
    registerAgent: (input = {}) => {
      const profile = options.identity.require();
      const runtime = normalizeRegisteredRuntime(input.runtime);
      const workspace = canonicalWorkspace(input.workspace ?? system.cwd());
      const workspaceLabel = basename(workspace);
      const name = qualifyName(profile, input.name || `${runtime}-${workspaceLabel}`);
      const agentId = input.agentId ?? system.makeId("agent");
      if (!/^agent_[0-9a-f]{16}$/u.test(agentId)) {
        throw new CommonsError("invalid explicit local Agent id", {
          code: "invalid_agent_id",
          details: {field: "agent_id"},
        });
      }
      const existing = input.agentId ? options.store.findAgent(agentId) : null;
      if (existing) {
        if (existing.runtime !== runtime || existing.workspace !== workspace) {
          throw new CommonsError("local Agent id is already reserved for another runtime session", {
            code: "runtime_session_identity_conflict",
            details: {agent_id: agentId},
          });
        }
        return {
          agent_id: existing.agent_id,
          task_id: existing.task_id,
          runtime: existing.runtime,
          workspace: existing.workspace,
          name: existing.name ?? name,
          user_name: profile.name,
          user_slug: profile.slug,
        };
      }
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
      publishAgentMutation(mutation);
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
      publishAgentMutation(mutation);
      return {ok: true, agent_id: agentId, heartbeat_at: heartbeatAt};
    },
    unregisterAgent: (agentId) => {
      const mutation = options.store.unregisterAgent(
        agentId,
        utcTimestamp(system.now),
        utcTimestamp(system.now),
      );
      publishAgentMutation(mutation);
      return {ok: true, agent_id: agentId, status: "offline"};
    },
    listAgents: () => options.store.listAgents(),
    showAgent: (agentId) => options.store.findAgent(agentId),
    createTask: (title, ownerAgentId = null) => {
      const mutation = options.store.createTask({title, ownerAgentId});
      publishTaskMutation(mutation);
      return {task_id: mutation.task.task_id, title: mutation.task.title, status: "created"};
    },
    updateTask: (taskId, input = {}) => {
      const mutation = options.store.updateTask(taskId, input);
      publishTaskMutation(mutation);
      return mutation.task;
    },
    listTasks: () => options.store.listTasks(),
    showTask: (taskId) => options.store.getTask(taskId),
    publishPlan: (input) => {
      const mutation = options.store.publishPlan(input);
      publishPlanMutation(mutation);
      return {
        plan_id: mutation.plan.plan_id,
        task_id: mutation.plan.task_id,
        version: mutation.plan.version,
      };
    },
    showPlans: (taskId) => options.store.showPlans(taskId),
    diffPlans: (taskId, fromVersion, toVersion) =>
      options.store.diffPlans(taskId, fromVersion, toVersion),
    sendMessage: sendCoordinatedMessage,
    listMessages: (agentId = null) => options.store.listMessages(agentId),
    fetchInbox: (agentId = null, inboxOptions = {}) =>
      options.store.fetchInbox(agentId, inboxOptions),
    readMessage: (messageId) => options.store.getMessage(messageId),
    readMessageArchive: (messageId) => options.store.getMessageArchive(messageId),
    replyMessage: (messageId, body, senderAgentId = null) => {
      const original = options.store.getMessage(messageId);
      const mutation = options.store.sendMessage({
        body,
        senderAgentId,
        recipientAgentId: original.sender_agent_id,
        taskId: original.task_id,
        threadId: original.thread_id,
        messageType: "answer",
      });
      publishMessageMutation(mutation);
      return {
        message_id: mutation.message.message_id,
        thread_id: mutation.message.thread_id,
        redacted: mutation.redacted,
      };
    },
    ackMessage: (messageId, agentId = null) => {
      const mutation = options.store.ackMessage(messageId, agentId);
      publishMessageAck(mutation);
      return agentId && mutation.receipt
        ? {
            ok: true,
            message_id: messageId,
            agent_id: agentId,
            acked_at: mutation.receipt.acked_at,
            newly_acked: mutation.newly_acked,
          }
        : {ok: true, message_id: messageId};
    },
    publishContext: (taskId, summary, senderAgentId = null) =>
      sendCoordinatedMessage({
        body: summary,
        senderAgentId,
        recipientAgentId: null,
        taskId,
        messageType: "context",
      }),
    requestContext: (recipientAgentId, taskId, reason, senderAgentId = null) =>
      sendCoordinatedMessage({
        body: `Context request: ${reason}`,
        senderAgentId,
        recipientAgentId,
        taskId,
        messageType: "context-request",
      }),
    showContext: (taskId = null) =>
      options.store
        .listMessages()
        .filter(
          (message) =>
            message.message_type === "context" && (taskId === null || message.task_id === taskId),
        ),
    attachArtifact: (input) => {
      const mutation = options.store.attachArtifact(input);
      publishArtifactMutation(mutation);
      return mutation.result;
    },
    listArtifacts: (taskId = null) => options.store.listArtifacts(taskId),
    showArtifact: (artifactId) => options.store.getArtifact(artifactId),
    auditRecent: (limit = 50) => options.store.auditRecent(limit),
    auditTask: (taskId, limit = 100) => options.store.auditTask(taskId, limit),
    auditResource: (resourceId, limit = 100) =>
      options.store.auditResource(resourceId, limit),
    verifyAudit: () => options.store.verifyAudit(),
    exportTaskMarkdown,
    exportResourceMarkdown,
    reconcileBoard,
    watch: watchLocal,
    addResourceAlias: (alias, canonicalResource) => {
      const mutation = options.store.addResourceAlias(alias, canonicalResource);
      publishCoordination(mutation.audits);
      return mutation.alias;
    },
    listResources: () => options.store.listResources(),
    showResource: (resourceId) => options.store.showResource(resourceId),
    acquireLease: (input) => {
      const decision = options.store.acquireLease(input);
      publishCoordination(decision.audits, decision.changedLeases);
      if (!decision.ok) throw decision.error;
      return {
        lease_id: decision.lease.lease_id,
        resource_id: decision.lease.resource_id,
        mode: decision.lease.mode,
        holder_agent_id: decision.lease.holder_agent_id,
        fencing_epoch: decision.lease.fencing_epoch,
        expires_at: decision.lease.expires_at,
      };
    },
    listLeases: (activeOnly = false) => options.store.listLeases(activeOnly),
    leaseConflicts: (resourceId, mode) => {
      const mutation = options.store.leaseConflicts(resourceId, mode);
      publishCoordination(mutation.audits, mutation.changedLeases ?? []);
      return mutation.value;
    },
    renewLease: (leaseId, input = {}) => {
      const decision = options.store.renewLease(leaseId, input);
      publishCoordination(decision.audits, decision.changedLeases);
      if (!decision.ok) throw decision.error;
      return {ok: true, lease_id: leaseId, expires_at: decision.lease.expires_at};
    },
    releaseLease: (leaseId, input = {}) => {
      const mutation = options.store.releaseLease(leaseId, input);
      publishCoordination(mutation.audits, [mutation.lease]);
      return {ok: true, lease_id: leaseId};
    },
    forceReleaseLease: (leaseId, input) => {
      const mutation = options.store.forceReleaseLease(leaseId, input);
      publishCoordination(mutation.audits, [mutation.lease]);
      return {ok: true, lease_id: leaseId, reason: input.reason};
    },
    startOperation: (input) => {
      const mutation = options.store.startOperation(input);
      publishCoordination([mutation.audit]);
      return {operation_id: mutation.operation.operation_id};
    },
    finishOperation: (operationId, input) => {
      const mutation = options.store.finishOperation(operationId, input);
      publishCoordination([mutation.audit]);
      return mutation.operation;
    },
    status: () => options.store.currentStatus(version),
  };
}
