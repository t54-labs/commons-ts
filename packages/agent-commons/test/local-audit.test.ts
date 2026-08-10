import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {hashAuditEvent} from "../src/core/index.js";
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

  it("binds actor, task, and resource attribution without changing the Python hash", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openLocalStore({paths});
    store.createTask({title: "Attribution evidence", ownerAgentId: "agent_owner"});
    expect(store.verifyAudit()).toEqual({ok: true, checked: 1, errors: []});

    const tamper = new Database(store.path);
    tamper
      .prepare(
        `UPDATE audit_events
         SET actor_agent_id = ?, task_id = ?, resource_id = ?
         WHERE event_id = 1`,
      )
      .run("agent_forged", "task_forged", "path:forged");
    tamper.close();
    expect(store.verifyAudit()).toEqual({
      ok: false,
      checked: 1,
      errors: [{event_id: 1, error: "attribution hash mismatch"}],
    });
    store.close();

    expect(() => openLocalStore({paths})).toThrowError(
      expect.objectContaining({code: "local_audit_attribution_invalid"}),
    );
  });

  it("rejects attribution metadata downgrade after a chain has been created", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = openLocalStore({paths});
    store.createTask({title: "Keep attribution evidence"});
    store.close();

    const tamper = new Database(paths.localDatabase);
    tamper
      .prepare("DELETE FROM schema_meta WHERE key IN (?, ?)")
      .run("local_audit_attribution_chain_v1", "local_audit_attribution_head_v1");
    tamper.close();
    expect(() => openLocalStore({paths})).toThrowError(
      expect.objectContaining({code: "local_audit_attribution_invalid"}),
    );
  });

  it("extends attribution over a compatible Python audit tail on reopen", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    openLocalStore({paths}).close();
    const payload = {source: "python"};
    const createdAt = "2026-08-06T07:30:00Z";
    const previousHash = "0".repeat(64);
    const legacyHash = hashAuditEvent(previousHash, "python.event", payload, createdAt);
    const python = new Database(paths.localDatabase);
    python
      .prepare(
        `INSERT INTO audit_events(
           event_type, actor_agent_id, task_id, resource_id, payload,
           prev_hash, event_hash, created_at
         ) VALUES(?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        "python.event",
        "agent_python",
        "task_python",
        "path:python",
        JSON.stringify(payload),
        previousHash,
        legacyHash,
        createdAt,
      );
    python.close();

    const reopened = openLocalStore({paths});
    expect(reopened.verifyAudit()).toEqual({ok: true, checked: 1, errors: []});
    reopened.close();
    const verification = new Database(paths.localDatabase, {readonly: true});
    expect(
      verification.prepare("SELECT COUNT(*) FROM audit_event_attributions").pluck().get(),
    ).toBe(1);
    verification.close();
  });
});
