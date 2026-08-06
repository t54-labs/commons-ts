import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-audit-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local audit storage", () => {
  it("filters audit history and reports hash, predecessor, and payload corruption", () => {
    const root = makeTemporaryDirectory();
    let identifier = 0;
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T07:20:00Z"),
      nowSeconds: () => 1_786_000_000,
      makeId: (prefix) => `${prefix}_${String(++identifier).padStart(16, "0")}`,
    });
    const task = store.createTask({title: "Verify the audit chain"});
    store.addResourceAlias("staging", "env:audit/staging");
    const lease = store.acquireLease({
      resourceId: "staging",
      mode: "exclusive",
      holderAgentId: "agent_audit",
    });
    if (!lease.ok) throw lease.error;

    expect(store.verifyAudit()).toEqual({ok: true, checked: 3, errors: []});
    expect(store.auditRecent(2).map((event) => event.event_type)).toEqual([
      "lease.granted",
      "resource.alias_added",
    ]);
    expect(store.auditRecent(0)).toEqual([]);
    expect(store.auditTask(task.task.task_id, 10)).toEqual([
      expect.objectContaining({event_type: "task.created"}),
    ]);
    expect(store.auditResource("ENV:AUDIT/STAGING", 10)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({event_type: "lease.granted"}),
        expect.objectContaining({event_type: "resource.alias_added"}),
      ]),
    );
    expect(store.auditResource("staging", 10)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({event_type: "lease.granted"}),
        expect.objectContaining({event_type: "resource.alias_added"}),
      ]),
    );

    const database = new Database(store.path);
    database.prepare("UPDATE audit_events SET payload = ? WHERE event_id = 1").run('{"title":"changed"}');
    database.prepare("UPDATE audit_events SET prev_hash = ? WHERE event_id = 2").run("f".repeat(64));
    database.prepare("UPDATE audit_events SET payload = ? WHERE event_id = 3").run("not-json");
    database.close();
    expect(store.verifyAudit()).toEqual({
      ok: false,
      checked: 3,
      errors: [
        {event_id: 1, error: "event_hash mismatch"},
        {event_id: 2, error: "prev_hash mismatch"},
        {event_id: 3, error: "payload invalid"},
      ],
    });
    store.close();
  });
});
