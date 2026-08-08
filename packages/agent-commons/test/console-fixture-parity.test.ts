import {mkdtempSync, readFileSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openRelayStore} from "../src/storage/index.js";
import {seedConsoleFixture} from "../src/testing/console-fixture.js";

const temporaryDirectories: string[] = [];
const pythonFixture = JSON.parse(
  readFileSync(
    new URL("../../../compatibility/fixtures/console/python-0.4.json", import.meta.url),
    "utf8",
  ),
) as {
  responses: {
    overview: {totals: Record<string, number>; projects: Array<Record<string, unknown>>};
    directory: {totals: Record<string, number>};
    agents_page: {page: Record<string, unknown>};
    tasks_page: {page: Record<string, unknown>};
    messages_page: {page: Record<string, unknown>};
    leases_page: {page: Record<string, unknown>};
  };
};

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-console-fixture-parity-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("TypeScript Console fixture parity", () => {
  it("matches the frozen Python fixture's stable counts and page boundaries", () => {
    const root = makeTemporaryDirectory();
    let sequence = 0;
    const now = new Date();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date(now),
      nowSeconds: () => now.getTime() / 1_000,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
    });
    seedConsoleFixture(store);
    const workspace = {id: "default", name: "T54 Agent Workspace", relay: "commons-relay"};

    const overview = store.consoleOverview(workspace);
    expect(overview.totals).toEqual(pythonFixture.responses.overview.totals);
    for (const project of overview.projects) {
      const expected = pythonFixture.responses.overview.projects.find(
        (candidate) => candidate["project_id"] === project.project_id,
      );
      expect(expected).toBeDefined();
      expect(project).toMatchObject({
        project_id: expected!["project_id"],
        display_name: expected!["display_name"],
        agent_count: expected!["agent_count"],
        active_agent_count: expected!["active_agent_count"],
        online_agent_count: expected!["online_agent_count"],
        idle_agent_count: expected!["idle_agent_count"],
        busy_agent_count: expected!["busy_agent_count"],
        task_count: expected!["task_count"],
        active_task_count: expected!["active_task_count"],
        blocked_task_count: expected!["blocked_task_count"],
        active_lease_count: expected!["active_lease_count"],
        message_count: expected!["message_count"],
        broadcast_count: expected!["broadcast_count"],
        direct_message_count: expected!["direct_message_count"],
      });
    }
    expect(store.consoleDirectory(workspace).totals).toEqual(
      pythonFixture.responses.directory.totals,
    );
    expect(store.consoleAgentsPage("commons-team").page).toEqual(
      pythonFixture.responses.agents_page.page,
    );
    expect(store.consoleTasksPage("commons-team").page).toEqual(
      pythonFixture.responses.tasks_page.page,
    );
    expect(store.consoleMessagesPage("commons-team", "broadcast").page).toEqual(
      pythonFixture.responses.messages_page.page,
    );
    expect(store.consoleLeasesPage("commons-team").page).toEqual(
      pythonFixture.responses.leases_page.page,
    );
    store.close();
  });
});
