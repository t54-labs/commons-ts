import Database from "better-sqlite3";
import {canonicalJson, utcTimestamp} from "../core/index.js";
import type {RelayStore} from "../storage/index.js";

export const CONSOLE_E2E_RELAY_TOKEN = "relay-e2e-token";
export const CONSOLE_E2E_ACCESS_TOKEN = "console-e2e-token";

const DEMO_USER_NAME = "Sergio";

interface FixtureAgent {
  project_id: string;
  agent_id: string;
  runtime: string;
  handle: string;
  contact_code: string;
  name: string;
  workspace: string;
  host?: string;
}

const agents: FixtureAgent[] = [
  {
    project_id: "commons-team",
    agent_id: "agent_codex_console",
    runtime: "codex",
    handle: "sergio-codex-console",
    contact_code: "CX7A21",
    name: "Console Builder",
    workspace: "commons",
    host: "sergio-mac-studio",
  },
  {
    project_id: "commons-team",
    agent_id: "agent_claude_relay",
    runtime: "claude-code",
    handle: "sergio-claude-relay",
    contact_code: "CL8B42",
    name: "Relay Engineer",
    workspace: "commons",
    host: "sergio-macbook-pro",
  },
  {
    project_id: "commons-team",
    agent_id: "agent_codex_review",
    runtime: "codex",
    handle: "sergio-codex-review",
    contact_code: "CR5D72",
    name: "Release Reviewer",
    workspace: "commons",
    host: "sergio-mac-studio",
  },
  {
    project_id: "commons-team",
    agent_id: "agent_claude_docs",
    runtime: "claude-code",
    handle: "sergio-claude-docs",
    contact_code: "CD9F31",
    name: "Docs Agent",
    workspace: "commons-docs",
    host: "docs-runner",
  },
  {
    project_id: "platform-api",
    agent_id: "agent_codex_platform",
    runtime: "codex",
    handle: "sergio-codex-platform",
    contact_code: "XR7P22",
    name: "Platform Integrator",
    workspace: "platform-api",
    host: "staging-workstation",
  },
];

function archiveAgent(index: number): FixtureAgent {
  const suffix = String(index).padStart(2, "0");
  return {
    project_id: "platform-api",
    agent_id: `agent_platform_archive_${suffix}`,
    runtime: "codex",
    handle: `sergio-platform-archive-${suffix}`,
    contact_code: `PA${suffix}X${String(index % 10)}`,
    name: `Archived Platform Agent ${suffix}`,
    workspace: "platform-api",
  };
}

function appendFixtureAudit(
  store: RelayStore,
  eventType: string,
  payload: Record<string, unknown>,
  projectId: string,
  actorAgentId: string,
  resourceId: string,
): void {
  const database = new Database(store.path);
  try {
    database
      .prepare(
        `INSERT INTO audit_events(project_id, event_type, actor_agent_id, resource_id, payload, created_at)
         VALUES(?, ?, ?, ?, ?, ?)`,
      )
      .run(
        projectId,
        eventType,
        actorAgentId,
        resourceId,
        canonicalJson(payload),
        utcTimestamp(),
      );
  } finally {
    database.close();
  }
}

export interface ConsoleFixtureSeed {
  architectureTaskId: string;
  activeLeaseId: string;
  planMessageId: string;
}

export function seedConsoleFixture(store: RelayStore): ConsoleFixtureSeed {
  for (const agent of [...agents, ...Array.from({length: 55}, (_, index) => archiveAgent(index))]) {
    store.registerAgent({...agent, user_name: DEMO_USER_NAME});
  }

  const architecture = store.createTask({
    project_id: "commons-team",
    title: "Ship Commons Console",
    summary: "Build and deploy the private Relay operations interface.",
    owner_agent_id: "agent_codex_console",
    status: "in_progress",
    current_step: "Validate the responsive dashboard",
    next_step: "Deploy the production bundle",
    progress_percent: 68,
  });
  store.createTask({
    project_id: "commons-team",
    title: "Harden operator authentication",
    summary: "Review session cookie and project isolation behavior.",
    owner_agent_id: "agent_claude_relay",
    status: "blocked",
    current_step: "Wait for deployment policy review",
    next_step: "Run the cross-project access suite",
    blocked_reason: "Deployment policy review is pending.",
    progress_percent: 42,
  });
  store.createTask({
    project_id: "commons-team",
    title: "Review production rollout",
    owner_agent_id: "agent_codex_review",
    status: "ready_for_review",
    current_step: "Inspect deployment evidence",
    next_step: "Publish release verdict",
    progress_percent: 85,
  });
  const docsTask = store.createTask({
    project_id: "commons-team",
    title: "Document Console operations",
    owner_agent_id: "agent_claude_docs",
    status: "completed",
    current_step: "Complete",
    next_step: "None",
    progress_percent: 100,
  });
  store.createTask({
    project_id: "platform-api",
    title: "Validate the staging API",
    owner_agent_id: "agent_codex_platform",
    status: "in_progress",
    current_step: "Run ledger smoke checks",
    next_step: "Publish signed evidence",
    progress_percent: 54,
  });

  const plan = store.sendMessage({
    project_id: "commons-team",
    sender_agent_id: "agent_codex_console",
    recipient: "broadcast",
    message_type: "plan",
    body: `PLAN [${architecture.task_id}]: finish the responsive Console, run browser E2E, then deploy behind Caddy.`,
  });
  const direct = store.sendMessage({
    project_id: "commons-team",
    sender_agent_id: "agent_claude_relay",
    recipient: "@sergio-codex-console",
    message_type: "review",
    body: "The session-cookie boundary looks sound. Please verify SSE reconnect before rollout.",
  });
  store.ackMessage(direct.message_id, "agent_codex_console", "commons-team");
  store.sendMessage({
    project_id: "commons-team",
    sender_agent_id: "agent_codex_review",
    recipient: "broadcast",
    message_type: "status",
    body: "Release review is active. No P0 findings so far; mobile evidence is still required.",
  });
  store.sendMessage({
    project_id: "commons-team",
    sender_agent_id: "agent_claude_docs",
    recipient: "broadcast",
    message_type: "summary",
    body: `DONE [${docsTask.task_id}]: Console operations guide is ready for deployment review.`,
  });

  const activeLease = store.acquireLease({
    project_id: "commons-team",
    resource_id: "deploy-slot:commons/production",
    holder_agent_id: "agent_codex_console",
    mode: "exclusive",
    ttl: "45m",
    reason: "Deploy Commons Console",
  });
  const reviewLease = store.acquireLease({
    project_id: "commons-team",
    resource_id: "path:commons/web",
    holder_agent_id: "agent_codex_review",
    mode: "read",
    ttl: "30m",
    reason: "Review frontend changes",
  });
  store.releaseLease(
    reviewLease.lease_id,
    "agent_codex_review",
    "commons-team",
    reviewLease.fencing_epoch,
  );

  store.heartbeatAgent({project_id: "commons-team", agent_id: "agent_claude_docs", status: "idle"});
  store.heartbeatAgent({project_id: "commons-team", agent_id: "agent_codex_review", status: "offline"});
  for (let index = 0; index < 55; index += 1) {
    store.heartbeatAgent({
      project_id: "platform-api",
      agent_id: `agent_platform_archive_${String(index).padStart(2, "0")}`,
      status: "offline",
    });
  }
  appendFixtureAudit(
    store,
    "deploy.ready",
    {
      lease_id: activeLease.lease_id,
      task_id: architecture.task_id,
      message_id: plan.message_id,
    },
    "commons-team",
    "agent_codex_console",
    "deploy-slot:commons/production",
  );
  return {
    architectureTaskId: architecture.task_id,
    activeLeaseId: activeLease.lease_id,
    planMessageId: plan.message_id,
  };
}
