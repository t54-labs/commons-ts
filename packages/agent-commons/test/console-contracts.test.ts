import {readFileSync} from "node:fs";

import {describe, expect, it} from "vitest";

import {
  ConsoleAgentDetailValidator,
  ConsoleAgentsPageValidator,
  ConsoleDayActivityValidator,
  ConsoleDirectorySnapshotValidator,
  ConsoleLeasesPageValidator,
  ConsoleLoginResultValidator,
  ConsoleLogoutResultValidator,
  ConsoleMessagesPageValidator,
  ConsoleOverviewValidator,
  ConsoleProjectDetailValidator,
  ConsoleProjectOverviewDetailValidator,
  ConsoleSessionValidator,
  ConsoleTasksPageValidator,
  ConsoleVillageSnapshotValidator,
  type ConsoleAgent,
  type ConsoleMessage,
  type ConsoleProjectSummary,
} from "../src/contracts/console.js";
import {consoleOpenApiDocument} from "../src/contracts/console-artifacts.js";

const pythonFixture = JSON.parse(readFileSync(
  new URL("../../../compatibility/fixtures/console/python-0.4.json", import.meta.url),
  "utf8",
)) as {
  sourceCommit: string;
  responses: Record<string, unknown>;
};

const project: ConsoleProjectSummary = {
  project_id: "fixture-console",
  display_name: "Fixture Console",
  description: "Synthetic Console contract fixture",
  created_at: "2026-08-08T00:00:00Z",
  updated_at: "2026-08-08T00:00:00Z",
  last_activity_at: "2026-08-08T00:00:00Z",
  agent_count: 1,
  active_agent_count: 1,
  online_agent_count: 1,
  idle_agent_count: 0,
  busy_agent_count: 1,
  task_count: 0,
  active_task_count: 0,
  blocked_task_count: 0,
  active_lease_count: 0,
  message_count: 1,
  broadcast_count: 1,
  direct_message_count: 0,
};

const agent: ConsoleAgent = {
  project_id: project.project_id,
  agent_id: "agent_fixture_console",
  handle: "sergio-codex-console-fixture",
  contact_code: "CNSL42",
  name: "Sergio-codex-console-fixture",
  user_name: "Sergio",
  user_slug: "sergio",
  runtime: "codex",
  host: "fixture-host",
  workspace: "fixture-console",
  task_id: null,
  status: "busy",
  registered_at: "2026-08-08T00:00:00Z",
  heartbeat_at: "2026-08-08T00:00:00Z",
  presence: "online",
  active: true,
  last_seen_at: "2026-08-08T00:00:00Z",
  last_seen_seconds: 0,
  current_task: null,
  active_lease_count: 0,
  message_count: 1,
};

const message: ConsoleMessage = {
  message_id: "msg_fixture_console",
  project_id: project.project_id,
  thread_id: "thread_fixture_console",
  sender_agent_id: agent.agent_id,
  recipient_agent_id: null,
  sender_handle: agent.handle,
  recipient_handle: null,
  sender_runtime: agent.runtime,
  message_type: "status",
  audience_policy: "active_agents_at_send",
  body: "Synthetic Console fixture status",
  acked_at: null,
  created_at: "2026-08-08T00:00:00Z",
  acked_count: 0,
  audience_count: 1,
};

describe("Console protocol contracts", () => {
  it("accepts every normalized response captured from the frozen Python Console fixture", () => {
    const validators = {
      login: ConsoleLoginResultValidator,
      session: ConsoleSessionValidator,
      overview: ConsoleOverviewValidator,
      village: ConsoleVillageSnapshotValidator,
      directory: ConsoleDirectorySnapshotValidator,
      day: ConsoleDayActivityValidator,
      project: ConsoleProjectDetailValidator,
      project_overview: ConsoleProjectOverviewDetailValidator,
      agents_page: ConsoleAgentsPageValidator,
      tasks_page: ConsoleTasksPageValidator,
      messages_page: ConsoleMessagesPageValidator,
      leases_page: ConsoleLeasesPageValidator,
      agent_detail: ConsoleAgentDetailValidator,
      logout: ConsoleLogoutResultValidator,
    } as const;

    expect(pythonFixture.sourceCommit).toBe("88fafd0063ecfb66eb8230ffeafa5cbefa2df353");
    expect(Object.keys(pythonFixture.responses).sort()).toEqual(Object.keys(validators).sort());
    for (const [name, validator] of Object.entries(validators)) {
      expect(validator.Check(pythonFixture.responses[name]), name).toBe(true);
    }
  });

  it("accepts schema-derived overview, village, and directory payloads", () => {
    expect(ConsoleOverviewValidator.Check({
      workspace: {id: "fixture", name: "Fixture", relay: "fixture-relay"},
      projects: [project],
      totals: {
        projects: 1,
        agents: 1,
        registered_agents: 1,
        active_agents: 1,
        online_agents: 1,
        idle_agents: 0,
        active_tasks: 0,
        blocked_tasks: 0,
        active_leases: 0,
        broadcasts: 1,
        direct_messages: 0,
      },
      recent_broadcasts: [{...message, project_display_name: project.display_name}],
      activity_calendar: [],
      latest_event_id: 1,
    })).toBe(true);

    expect(ConsoleVillageSnapshotValidator.Check({
      workspace: {id: "fixture", name: "Fixture", relay: "fixture-relay"},
      projects: [{project, agents: [agent], recent_messages: [message], has_more_agents: false}],
      agent_limit_per_project: 8,
      generated_at: "2026-08-08T00:00:00Z",
    })).toBe(true);

    expect(ConsoleDirectorySnapshotValidator.Check({
      workspace: {id: "fixture", name: "Fixture", relay: "fixture-relay"},
      users: [{
        user_slug: "sergio",
        user_name: "Sergio",
        agent_count: 1,
        active_agent_count: 1,
        online_agent_count: 1,
        project_count: 1,
        projects: [{
          project_id: project.project_id,
          display_name: project.display_name,
          agent_count: 1,
          active_agent_count: 1,
        }],
        runtimes: ["codex"],
        last_seen_at: "2026-08-08T00:00:00Z",
        last_seen_seconds: 0,
      }],
      agents: [{...agent, project_display_name: project.display_name}],
      projects: [{
        ...project,
        user_count: 1,
        user_names: ["Sergio"],
        unattributed_agent_count: 0,
      }],
      totals: {
        projects: 1,
        users: 1,
        registered_agents: 1,
        active_agents: 1,
        unattributed_agents: 0,
      },
      generated_at: "2026-08-08T00:00:00Z",
    })).toBe(true);
  });

  it("rejects undeclared fields from Console responses", () => {
    expect(ConsoleOverviewValidator.Check({
      workspace: {id: "fixture", name: "Fixture", relay: "fixture-relay"},
      projects: [],
      totals: {
        projects: 0,
        agents: 0,
        registered_agents: 0,
        active_agents: 0,
        online_agents: 0,
        idle_agents: 0,
        active_tasks: 0,
        blocked_tasks: 0,
        active_leases: 0,
        broadcasts: 0,
        direct_messages: 0,
      },
      recent_broadcasts: [],
      activity_calendar: [],
      latest_event_id: 0,
      undeclared_private_state: true,
    })).toBe(false);
  });

  it("binds every Console route and SSE event to the generated OpenAPI document", () => {
    const document = consoleOpenApiDocument() as {
      openapi: string;
      paths: Record<string, Record<string, unknown>>;
      components: {schemas: Record<string, unknown>; securitySchemes: Record<string, unknown>};
    };
    expect(document.openapi).toBe("3.1.0");
    expect(Object.keys(document.paths).toSorted()).toEqual([
      "/v1/console/day",
      "/v1/console/directory",
      "/v1/console/events",
      "/v1/console/overview",
      "/v1/console/projects",
      "/v1/console/projects/{projectId}",
      "/v1/console/projects/{projectId}/activity",
      "/v1/console/projects/{projectId}/agents",
      "/v1/console/projects/{projectId}/agents/{agentId}",
      "/v1/console/projects/{projectId}/broadcasts",
      "/v1/console/projects/{projectId}/direct_messages",
      "/v1/console/projects/{projectId}/leases",
      "/v1/console/projects/{projectId}/messages",
      "/v1/console/projects/{projectId}/summary",
      "/v1/console/projects/{projectId}/tasks",
      "/v1/console/session",
      "/v1/console/village",
    ]);
    expect(document.components.securitySchemes).toHaveProperty("consoleSession");
    expect(document.components.schemas).toEqual(
      expect.objectContaining({Overview: expect.any(Object), ActivityEvent: expect.any(Object), Error: expect.any(Object)}),
    );
    expect(document.paths["/v1/console/events"]?.["get"]).toEqual(
      expect.objectContaining({operationId: "streamConsoleEvents"}),
    );
  });
});
