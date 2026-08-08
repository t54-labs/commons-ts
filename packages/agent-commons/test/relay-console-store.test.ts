import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {
  ConsoleAgentDetailValidator,
  ConsoleAgentsPageValidator,
  ConsoleDayActivityValidator,
  ConsoleDirectorySnapshotValidator,
  ConsoleLeasesPageValidator,
  ConsoleMessagesPageValidator,
  ConsoleOverviewValidator,
  ConsoleProjectDetailValidator,
  ConsoleProjectOverviewDetailValidator,
  ConsoleTasksPageValidator,
  ConsoleVillageSnapshotValidator,
} from "../src/contracts/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-console-store-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay Console SQLite read model", () => {
  it("builds authenticated Console views, cursors, directory attribution, and global activity", () => {
    const root = makeTemporaryDirectory();
    const current = new Date("2026-08-08T12:00:00Z");
    let sequence = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date(current),
      nowSeconds: () => current.getTime() / 1_000,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      randomIndex: () => 0,
    });
    const alpha = store.registerAgent({
      project_id: "alpha-project",
      runtime: "codex",
      user_name: "Sergio",
      handle: "sergio-alpha-builder",
      contact_code: "ALPHA1",
      host: "Fixture Mac",
      workspace: "alpha",
    });
    const reviewer = store.registerAgent({
      project_id: "alpha-project",
      runtime: "claude-code",
      user_name: "Sergio",
      handle: "sergio-alpha-reviewer",
      contact_code: "ALPHA2",
      host: "Fixture Linux",
      workspace: "alpha",
    });
    const beta = store.registerAgent({
      project_id: "beta-project",
      runtime: "cline",
      user_name: "Taylor",
      handle: "taylor-beta-runner",
      contact_code: "BETA01",
      host: "Fixture Windows",
      workspace: "beta",
    });
    const task = store.createTask({
      project_id: "alpha-project",
      title: "Implement Console read model",
      owner_agent_id: alpha.agent_id,
      status: "in_progress",
      current_step: "Write SQLite projections",
      progress_percent: 60,
    });
    const firstBroadcast = store.sendMessage({
      project_id: "alpha-project",
      sender_agent_id: alpha.agent_id,
      recipient: "broadcast",
      message_type: "plan",
      body: "PLAN: implement the Console read model",
    });
    store.sendMessage({
      project_id: "alpha-project",
      sender_agent_id: reviewer.agent_id,
      recipient: "broadcast",
      message_type: "review",
      body: "REVIEW: verify pagination",
    });
    store.sendMessage({
      project_id: "alpha-project",
      sender_agent_id: alpha.agent_id,
      recipient: reviewer.agent_id,
      message_type: "context",
      body: "Please inspect the cursor boundary",
    });
    store.sendMessage({
      project_id: "beta-project",
      sender_agent_id: beta.agent_id,
      recipient: "broadcast",
      message_type: "status",
      body: "STATUS: beta is ready",
    });
    store.acquireLease({
      project_id: "alpha-project",
      resource_id: "path:alpha/console",
      holder_agent_id: alpha.agent_id,
      mode: "exclusive",
      ttl: "30m",
      reason: "Implement Console read model",
    });
    store.heartbeatAgent({
      project_id: "alpha-project",
      agent_id: reviewer.agent_id,
      status: "offline",
    });

    const workspace = {id: "fixture", name: "Fixture Team", relay: "commons-relay"};
    const overview = store.consoleOverview(workspace);
    expect(ConsoleOverviewValidator.Check(overview)).toBe(true);
    expect(overview.totals).toMatchObject({
      projects: 2,
      registered_agents: 3,
      active_agents: 2,
      active_tasks: 1,
      active_leases: 1,
      broadcasts: 3,
      direct_messages: 1,
    });
    expect(overview.recent_broadcasts[0]).toMatchObject({
      project_id: "beta-project",
      project_display_name: "Beta Project",
    });

    const village = store.consoleVillage(workspace);
    expect(ConsoleVillageSnapshotValidator.Check(village)).toBe(true);
    expect(
      village.projects.find((entry) => entry.project.project_id === "alpha-project")?.agents,
    ).toEqual([
      expect.objectContaining({
        agent_id: alpha.agent_id,
        current_task: expect.objectContaining({task_id: task.task_id}),
      }),
    ]);

    const directory = store.consoleDirectory(workspace);
    expect(ConsoleDirectorySnapshotValidator.Check(directory)).toBe(true);
    expect(directory.users.map((user) => user.user_name)).toEqual(["Sergio", "Taylor"]);
    expect(directory.projects).toEqual(
      expect.arrayContaining([
        expect.objectContaining({project_id: "alpha-project", user_count: 1, user_names: ["Sergio"]}),
      ]),
    );

    const project = store.consoleProject("alpha-project");
    expect(ConsoleProjectDetailValidator.Check(project)).toBe(true);
    expect(project.messages).toHaveLength(3);
    expect(project.broadcasts).toHaveLength(2);
    expect(project.direct_messages).toHaveLength(1);

    const projectOverview = store.consoleProjectOverview("alpha-project");
    expect(ConsoleProjectOverviewDetailValidator.Check(projectOverview)).toBe(true);
    expect(projectOverview.tasks[0]).toMatchObject({task_id: task.task_id});

    const agentPage = store.consoleAgentsPage("alpha-project", {limit: 1, filter: "all"});
    expect(ConsoleAgentsPageValidator.Check(agentPage)).toBe(true);
    expect(agentPage.page).toMatchObject({has_more: true, returned_count: 1});
    const secondAgentPage = store.consoleAgentsPage("alpha-project", {
      limit: 1,
      filter: "all",
      cursor: agentPage.page.next_cursor,
    });
    expect(secondAgentPage.agents).toHaveLength(1);
    expect(secondAgentPage.agents[0]?.agent_id).not.toBe(agentPage.agents[0]?.agent_id);

    const taskPage = store.consoleTasksPage("alpha-project", {limit: 1, filter: "active"});
    expect(ConsoleTasksPageValidator.Check(taskPage)).toBe(true);
    expect(taskPage.tasks[0]).toMatchObject({task_id: task.task_id});

    const messagePage = store.consoleMessagesPage("alpha-project", "broadcast", {limit: 1});
    expect(ConsoleMessagesPageValidator.Check(messagePage)).toBe(true);
    expect(messagePage.page.has_more).toBe(true);
    const olderMessagePage = store.consoleMessagesPage("alpha-project", "broadcast", {
      limit: 1,
      cursor: messagePage.page.next_cursor,
    });
    expect(olderMessagePage.broadcasts[0]).toMatchObject({message_id: firstBroadcast.message_id});
    expect(() =>
      store.consoleMessagesPage("alpha-project", "broadcast", {cursor: "invalid"}),
    ).toThrowError(expect.objectContaining({code: "invalid_cursor"}));

    const leasePage = store.consoleLeasesPage("alpha-project", {filter: "active"});
    expect(ConsoleLeasesPageValidator.Check(leasePage)).toBe(true);
    expect(leasePage.leases[0]).toMatchObject({effective_state: "active", holder_agent_id: alpha.agent_id});

    const detail = store.consoleAgentDetail("alpha-project", reviewer.agent_id);
    expect(ConsoleAgentDetailValidator.Check(detail)).toBe(true);
    expect(detail.direct_messages.items).toHaveLength(1);

    const day = store.consoleDayActivity("2026-08-08");
    expect(ConsoleDayActivityValidator.Check(day)).toBe(true);
    expect(day.totals.total).toBeGreaterThan(0);
    expect(day.events[0]?.project_display_name).toBeTypeOf("string");
    expect(() => store.consoleDayActivity("2026-02-30")).toThrowError(
      expect.objectContaining({code: "invalid_calendar_date"}),
    );

    const events = store.consoleEventsAfter(null, 0, 500);
    expect(events.length).toBeGreaterThan(0);
    expect(events.map((event) => event.event_id)).toEqual(
      events.map((event) => event.event_id).toSorted((left, right) => left - right),
    );
    store.close();
  });
});
