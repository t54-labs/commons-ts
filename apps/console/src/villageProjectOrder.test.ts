import {describe, expect, it} from "vitest";
import type {ProjectSummary, VillageProject} from "./types";
import {orderProjectsByStableId} from "./villageProjectOrder";

function project(projectId: string, lastActivity: string, activeAgentCount: number): VillageProject {
  const summary: ProjectSummary = {
    project_id: projectId,
    display_name: projectId,
    description: null,
    created_at: "2026-08-01T00:00:00Z",
    updated_at: lastActivity,
    last_activity_at: lastActivity,
    agent_count: activeAgentCount,
    active_agent_count: activeAgentCount,
    online_agent_count: activeAgentCount,
    idle_agent_count: 0,
    busy_agent_count: activeAgentCount,
    task_count: 0,
    active_task_count: 0,
    blocked_task_count: 0,
    active_lease_count: 0,
    message_count: 0,
    broadcast_count: 0,
    direct_message_count: 0,
  };
  return {
    project: summary,
    agents: [],
    recent_messages: [],
    has_more_agents: false,
  };
}

describe("village project order", () => {
  it("keeps positions stable regardless of activity or active-Agent count", () => {
    const projects = [
      project("zeta", "2026-08-10T03:00:00Z", 9),
      project("Alpha", "2026-08-10T01:00:00Z", 1),
      project("mid", "2026-08-10T02:00:00Z", 4),
    ];

    expect(orderProjectsByStableId(projects).map((entry) => entry.project.project_id)).toEqual([
      "Alpha",
      "mid",
      "zeta",
    ]);
  });

  it("uses binary ID order to break NOCASE ties without mutating the input", () => {
    const projects = [
      project("alpha", "2026-08-10T03:00:00Z", 3),
      project("Alpha", "2026-08-10T01:00:00Z", 1),
    ];
    const originalOrder = projects.map((entry) => entry.project.project_id);
    const ranked = orderProjectsByStableId(projects);

    expect(ranked).not.toBe(projects);
    expect(ranked.map((entry) => entry.project.project_id)).toEqual(["Alpha", "alpha"]);
    expect(projects.map((entry) => entry.project.project_id)).toEqual(originalOrder);
  });

  it("matches SQLite UTF-8 byte order beyond the basic multilingual plane", () => {
    const supplementary = "\u{10000}";
    const privateUseBmp = "\u{e000}";
    const projects = [
      project(supplementary, "2026-08-10T01:00:00Z", 1),
      project(privateUseBmp, "2026-08-10T02:00:00Z", 2),
    ];

    expect(orderProjectsByStableId(projects).map((entry) => entry.project.project_id)).toEqual([
      privateUseBmp,
      supplementary,
    ]);
  });
});
