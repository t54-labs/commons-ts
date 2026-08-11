import Database from "better-sqlite3";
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
  it("keeps overview and village Projects in stable case-insensitive ID order", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({
      paths,
      now: () => new Date("2026-08-10T04:00:00Z"),
      nowSeconds: () => new Date("2026-08-10T04:00:00Z").getTime() / 1_000,
      requireUserPrefix: false,
    });
    const database = new Database(paths.relayDatabase);
    const insertProject = database.prepare(
      `INSERT INTO projects(project_id, display_name, created_at, updated_at, last_activity_at)
       VALUES(?, ?, ?, ?, ?)`,
    );
    insertProject.run(
      "zeta",
      "Zeta",
      "2026-08-10T01:00:00Z",
      "2026-08-10T03:00:00Z",
      "2026-08-10T03:00:00Z",
    );
    insertProject.run(
      "alpha",
      "alpha",
      "2026-08-10T01:00:00Z",
      "2026-08-10T02:00:00Z",
      "2026-08-10T02:00:00Z",
    );
    insertProject.run(
      "Alpha",
      "Alpha",
      "2026-08-10T01:00:00Z",
      "2026-08-10T01:00:00Z",
      "2026-08-10T01:00:00Z",
    );
    const insertAgent = database.prepare(
      `INSERT INTO agents(
         project_id, agent_id, handle, runtime, status, registered_at, heartbeat_at
       ) VALUES(?, ?, ?, 'codex', 'online', ?, ?)`,
    );
    for (const [projectId, count] of [["zeta", 3], ["alpha", 2], ["Alpha", 1]] as const) {
      for (let index = 0; index < count; index += 1) {
        insertAgent.run(
          projectId,
          `${projectId}-agent-${String(index)}`,
          `${projectId}-agent-${String(index)}`,
          "2026-08-10T03:59:00Z",
          "2026-08-10T03:59:00Z",
        );
      }
    }

    const workspace = {id: "fixture", name: "Fixture Team", relay: "commons-relay"};
    const expectedOrder = store
      .consoleOverview(workspace)
      .projects.map((project) => project.project_id);
    expect(expectedOrder.map((projectId) => projectId.toLowerCase())).toEqual([
      "alpha",
      "alpha",
      "zeta",
    ]);
    expect(
      store.consoleVillage(workspace).projects.map((entry) => entry.project.project_id),
    ).toEqual(expectedOrder);

    database
      .prepare(
        `UPDATE projects SET last_activity_at = CASE project_id
           WHEN 'Alpha' THEN '2026-08-10T04:03:00Z'
           WHEN 'alpha' THEN '2026-08-10T04:02:00Z'
           ELSE '2026-08-10T04:01:00Z'
         END`,
      )
      .run();
    insertAgent.run(
      "Alpha",
      "Alpha-agent-extra",
      "Alpha-agent-extra",
      "2026-08-10T03:59:00Z",
      "2026-08-10T03:59:00Z",
    );

    expect(
      store.consoleOverview(workspace).projects.map((project) => project.project_id),
    ).toEqual(expectedOrder);
    expect(
      store.consoleVillage(workspace).projects.map((entry) => entry.project.project_id),
    ).toEqual(expectedOrder);
    database.close();
    store.close();
  });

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

  it("bounds large Project pages while preserving Agent and receipt aggregates", () => {
    const root = makeTemporaryDirectory();
    let sequence = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-08T12:00:00Z"),
      nowSeconds: () => new Date("2026-08-08T12:00:00Z").getTime() / 1_000,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      requireUserPrefix: false,
    });
    const projectId = "console-large";
    for (let index = 0; index < 40; index += 1) {
      store.registerAgent({
        project_id: projectId,
        agent_id: `agent_${String(index).padStart(2, "0")}`,
        runtime: "codex",
        handle: `agent-${String(index).padStart(2, "0")}`,
      });
    }
    const task = store.createTask({
      project_id: projectId,
      title: "Profile a large Console Project",
      owner_agent_id: "agent_00",
      status: "in_progress",
    });
    const lease = store.acquireLease({
      project_id: projectId,
      resource_id: "path:console-large/shared",
      holder_agent_id: "agent_00",
      mode: "exclusive",
      ttl: "30m",
    });
    const sent = Array.from({length: 220}, (_, index) =>
      store.sendMessage({
        project_id: projectId,
        sender_agent_id: `agent_${String(index % 40).padStart(2, "0")}`,
        recipient: "broadcast",
        message_type: "status",
        body: `Large Project status ${index}`,
      }),
    );
    const latest = sent.at(-1)!;
    store.ackMessage(latest.message_id, "agent_01", projectId);

    const agents = store.consoleAgentsPage(projectId, {limit: 500, filter: "all"});
    expect(agents.agents).toHaveLength(40);
    expect(agents.page).toMatchObject({limit: 100, returned_count: 40, has_more: false});
    expect(agents.agents.find((agent) => agent.agent_id === "agent_00")).toMatchObject({
      current_task: expect.objectContaining({task_id: task.task_id}),
      active_lease_count: 1,
      message_count: 6,
    });

    const project = store.consoleProject(projectId);
    expect(project.broadcasts).toHaveLength(200);
    expect(project.broadcasts[0]).toMatchObject({
      message_id: latest.message_id,
      audience_count: 39,
      acked_count: 1,
    });
    const broadcasts = store.consoleMessagesPage(projectId, "broadcast", {limit: 500});
    expect(broadcasts.broadcasts).toHaveLength(100);
    expect(broadcasts.page).toMatchObject({limit: 100, returned_count: 100, has_more: true});
    expect(lease.state).toBe("active");
    store.close();
  });

  it("buckets UTC activity by day and paginates an overflowing day without gaps", () => {
    const root = makeTemporaryDirectory();
    const current = new Date("2026-08-08T12:00:00Z");
    let sequence = 0;
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openRelayStore({
      paths,
      now: () => current,
      nowSeconds: () => current.getTime() / 1_000,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      requireUserPrefix: false,
    });
    store.registerAgent({
      project_id: "demo",
      agent_id: "agent_a",
      runtime: "codex",
      handle: "agent-a",
    });
    store.createTask({
      project_id: "demo",
      title: "Calendar fixture task",
      owner_agent_id: "agent_a",
      status: "in_progress",
    });
    store.sendMessage({
      project_id: "demo",
      sender_agent_id: "agent_a",
      recipient: "broadcast",
      message_type: "status",
      body: "Calendar fixture broadcast",
    });
    const database = new Database(store.path);
    database
      .prepare(
        `INSERT INTO audit_events(project_id, event_type, actor_agent_id, payload, created_at)
         VALUES('demo', 'lease.granted', 'agent_a', '{}', ?)`,
      )
      .run("2026-08-06T12:00:00Z");

    const calendar = store.consoleOverview({id: "fixture", name: "Fixture", relay: "relay"})
      .activity_calendar;
    expect(calendar).toHaveLength(7);
    expect(calendar.at(-1)).toMatchObject({date: "2026-08-08"});
    expect(calendar.at(-1)!.agents).toBeGreaterThanOrEqual(1);
    expect(calendar.at(-1)!.tasks).toBeGreaterThanOrEqual(1);
    expect(calendar.at(-1)!.messages).toBeGreaterThanOrEqual(1);
    expect(calendar.at(-3)).toMatchObject({date: "2026-08-06", leases: 1, total: 1});
    expect(calendar[0]?.total).toBe(0);
    expect(store.consoleProjectOverview("demo").activity_calendar.at(-3)).toMatchObject({
      date: "2026-08-06",
      leases: 1,
    });

    const today = store.consoleDayActivity("2026-08-08");
    expect(today.totals).toMatchObject({agents: 1, tasks: 1, messages: 1});
    expect(today.totals.total).toBe(today.events.length);
    expect(today.events.every((event) => event.created_at.startsWith(today.date))).toBe(true);
    expect(today.events.some((event) => event.actor_handle === "agent-a")).toBe(true);
    const backdated = store.consoleDayActivity("2026-08-06", {projectId: "demo"});
    expect(backdated.totals).toMatchObject({total: 1, leases: 1});
    expect(backdated.events[0]?.event_type).toBe("lease.granted");
    expect(() => store.consoleDayActivity("2026-8-08")).toThrowError(
      expect.objectContaining({code: "invalid_calendar_date"}),
    );

    store.registerAgent({
      project_id: "overflow",
      agent_id: "overflow-agent",
      runtime: "codex",
    });
    database.prepare("DELETE FROM audit_events WHERE project_id = 'overflow'").run();
    const insert = database.prepare(
      `INSERT INTO audit_events(project_id, event_type, actor_agent_id, payload, created_at)
       VALUES('overflow', 'message.sent', 'overflow-agent', '{}', '2026-08-08T12:00:00Z')`,
    );
    database.transaction(() => {
      for (let index = 0; index < 250; index += 1) insert.run();
    })();

    const pages = [];
    let beforeEventId: number | undefined;
    do {
      const page = store.consoleDayActivity("2026-08-08", {
        projectId: "overflow",
        limit: 100,
        ...(beforeEventId === undefined ? {} : {beforeEventId}),
      });
      pages.push(page);
      beforeEventId = page.page.next_cursor === null
        ? undefined
        : Number(page.page.next_cursor);
    } while (pages.at(-1)!.page.next_cursor !== null);
    expect(pages.map((page) => page.events.length)).toEqual([100, 100, 50]);
    expect(pages[0]?.totals).toMatchObject({total: 250, messages: 250});
    expect(pages.at(-1)?.page.window_complete).toBe(true);
    expect(
      new Set(pages.flatMap((page) => page.events.map((event) => event.event_id))).size,
    ).toBe(250);

    const workspacePlan = database
      .prepare(
        "EXPLAIN QUERY PLAN SELECT event_type, COUNT(*) FROM audit_events WHERE created_at >= ? AND created_at < ? GROUP BY event_type",
      )
      .all("2026-08-08T00:00:00Z", "2026-08-09T00:00:00Z") as Array<{detail: string}>;
    const projectPlan = database
      .prepare(
        "EXPLAIN QUERY PLAN SELECT event_type, COUNT(*) FROM audit_events WHERE project_id = ? AND created_at >= ? AND created_at < ? GROUP BY event_type",
      )
      .all("overflow", "2026-08-08T00:00:00Z", "2026-08-09T00:00:00Z") as Array<{
        detail: string;
      }>;
    expect(workspacePlan.map((row) => row.detail).join(" ")).toContain("idx_audit_created_at");
    expect(projectPlan.map((row) => row.detail).join(" ")).toContain(
      "idx_audit_project_created_at",
    );
    database.close();
    store.close();
  });
});
