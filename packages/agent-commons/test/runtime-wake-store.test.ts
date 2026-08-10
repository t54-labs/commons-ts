import Database from "better-sqlite3";
import {mkdtempSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {Worker} from "node:worker_threads";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openRuntimeWakeStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function temporaryHome(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-runtime-wake-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  const {rm} = await import("node:fs/promises");
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, {
      force: true,
      recursive: true,
    })),
  );
});

const scope = {
  remote: "default",
  project: "commons-team",
  subscriber: "subscriber_1",
} as const;

function workerResult<T>(worker: Worker): Promise<T> {
  return new Promise((resolve, reject) => {
    let result: T | undefined;
    worker.on("message", (message: T) => {
      result = message;
    });
    worker.once("error", reject);
    worker.once("exit", (code) => {
      if (code !== 0) {
        reject(new Error(`runtime wake test worker exited with code ${String(code)}`));
      } else if (result === undefined) {
        reject(new Error("runtime wake test worker exited without a result"));
      } else {
        resolve(result);
      }
    });
  });
}

describe("runtime wake store", () => {
  it("persists private, capability-checked wake targets", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeWakeStore({
      paths,
      now: () => new Date("2026-08-08T06:00:00Z"),
    });
    try {
      expect(statSync(paths.runtimeWakeDatabase).mode & 0o777).toBe(0o600);
      expect(store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "cline",
        workspace: "/workspace/project",
      })).toMatchObject({
        ...scope,
        mode: "next_turn",
        executable: null,
        session_id: null,
        enabled: true,
        generation: 1,
      });
      expect(store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "claude-code",
        mode: "session_resume",
        executable: "/opt/claude",
        workspace: "/workspace/project",
        session_id: "session_1",
        timeout_seconds: 120,
      })).toMatchObject({
        runtime: "claude-code",
        mode: "session_resume",
        session_id: "session_1",
        timeout_seconds: 120,
        generation: 2,
      });
      expect(() => store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "cline",
        mode: "session_resume",
        executable: "/opt/cline",
        workspace: "/workspace/project",
        session_id: "session_1",
      })).toThrowError(expect.objectContaining({code: "runtime_wake_mode_unsupported"}));
      expect(() => store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        mode: "new_run",
        executable: "codex",
        workspace: "/workspace/project",
      })).toThrowError(expect.objectContaining({code: "invalid_runtime_wake_state"}));
      expect(store.listTargets()).toHaveLength(1);
      expect(store.removeTarget({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.getTarget(scope)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("initializes one schema version across concurrent first opens", async () => {
    const home = temporaryHome();
    const workerCount = 8;
    const barrier = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT);
    const configUrl = new URL("../dist/config/index.js", import.meta.url).href;
    const storageUrl = new URL("../dist/storage/index.js", import.meta.url).href;
    const source = `
      const {parentPort, workerData} = require("node:worker_threads");
      void (async () => {
        const [{createCommonsPaths}, {openRuntimeWakeStore}] = await Promise.all([
          import(workerData.configUrl),
          import(workerData.storageUrl),
        ]);
        const arrivals = new Int32Array(workerData.barrier);
        const arrived = Atomics.add(arrivals, 0, 1) + 1;
        if (arrived === workerData.workerCount) Atomics.notify(arrivals, 0);
        while (Atomics.load(arrivals, 0) < workerData.workerCount) {
          Atomics.wait(arrivals, 0, Atomics.load(arrivals, 0), 1000);
        }
        const paths = createCommonsPaths({COMMONS_HOME: workerData.home});
        const store = openRuntimeWakeStore({
          paths,
          ownerProcessToken: "shared-test-process",
        });
        const version = store.schemaVersion();
        store.close();
        parentPort.postMessage(version);
      })().catch((error) => {
        throw error;
      });
    `;
    const results = await Promise.all(
      Array.from({length: workerCount}, () => workerResult<number>(new Worker(source, {
        eval: true,
        workerData: {barrier, configUrl, home, storageUrl, workerCount},
      }))),
    );
    expect(results).toEqual(Array.from({length: workerCount}, () => 3));

    const paths = createCommonsPaths({COMMONS_HOME: home});
    const database = new Database(paths.runtimeWakeDatabase, {readonly: true});
    try {
      expect(database.prepare(
        "SELECT value FROM runtime_wake_meta WHERE key = 'schema_version'",
      ).pluck().all()).toEqual(["3"]);
    } finally {
      database.close();
    }
  });

  it("does not rerun migrations when the complete current schema is reopened", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    openRuntimeWakeStore({paths}).close();

    const reopened = openRuntimeWakeStore({
      paths,
      migrationFaultInjector: () => {
        throw new Error("current runtime wake schema must not migrate");
      },
    });
    expect(reopened.schemaVersion()).toBe(3);
    reopened.close();
  });

  it("migrates additive tombstones and execution receipts from version 1", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const initial = openRuntimeWakeStore({paths});
    initial.close();
    const legacy = new Database(paths.runtimeWakeDatabase);
    try {
      legacy.prepare(
        "UPDATE runtime_wake_meta SET value = '1' WHERE key = 'schema_version'",
      ).run();
      legacy.exec("ALTER TABLE runtime_wake_notifications DROP COLUMN executed_at;");
      legacy.exec("DROP TABLE runtime_wake_tombstones; DROP TABLE runtime_wake_activations;");
    } finally {
      legacy.close();
    }
    const migrated = openRuntimeWakeStore({paths});
    try {
      expect(migrated.schemaVersion()).toBe(3);
      const database = new Database(paths.runtimeWakeDatabase, {readonly: true});
      try {
        expect(database.prepare(
          "SELECT value FROM runtime_wake_meta WHERE key = 'schema_version'",
        ).pluck().get()).toBe("3");
        expect(database.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_wake_tombstones'",
        ).pluck().get()).toBe("runtime_wake_tombstones");
        expect(database.prepare(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'runtime_wake_activations'",
        ).pluck().get()).toBe("runtime_wake_activations");
        expect(database.prepare(
          "PRAGMA table_info(runtime_wake_tombstones)",
        ).all()).toEqual(expect.arrayContaining([
          expect.objectContaining({name: "agent_id", notnull: 1}),
        ]));
        expect(database.prepare(
          "PRAGMA table_info(runtime_wake_notifications)",
        ).all()).toEqual(expect.arrayContaining([
          expect.objectContaining({name: "executed_at", notnull: 0}),
        ]));
      } finally {
        database.close();
      }
    } finally {
      migrated.close();
    }
  });

  it("migrates the additive execution receipt from version 2", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    openRuntimeWakeStore({paths}).close();
    const legacy = new Database(paths.runtimeWakeDatabase);
    try {
      legacy.prepare(
        "UPDATE runtime_wake_meta SET value = '2' WHERE key = 'schema_version'",
      ).run();
      legacy.exec("ALTER TABLE runtime_wake_notifications DROP COLUMN executed_at;");
    } finally {
      legacy.close();
    }

    const migrated = openRuntimeWakeStore({paths});
    try {
      expect(migrated.schemaVersion()).toBe(3);
      const database = new Database(paths.runtimeWakeDatabase, {readonly: true});
      try {
        expect(database.prepare(
          "SELECT value FROM runtime_wake_meta WHERE key = 'schema_version'",
        ).pluck().get()).toBe("3");
        expect(database.prepare(
          "PRAGMA table_info(runtime_wake_notifications)",
        ).all()).toEqual(expect.arrayContaining([
          expect.objectContaining({name: "executed_at", notnull: 0}),
        ]));
      } finally {
        database.close();
      }
    } finally {
      migrated.close();
    }
  });

  it("reconciles unread message identifiers without storing message bodies", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let current = new Date("2026-08-08T06:00:00Z");
    const store = openRuntimeWakeStore({paths, now: () => current});
    try {
      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 10,
        message_ids: ["msg_1", "msg_2", "msg_2"],
        window_complete: true,
      })).toEqual({
        inserted: 2,
        reactivated: 0,
        cleared: 0,
        pending: 2,
        window_complete: true,
        event_id: 10,
        ignored_stale: false,
      });

      current = new Date("2026-08-08T06:01:00Z");
      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 11,
        message_ids: ["msg_2"],
        window_complete: false,
      })).toMatchObject({cleared: 0, pending: 2, window_complete: false});

      current = new Date("2026-08-08T06:02:00Z");
      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 12,
        message_ids: ["msg_2"],
        window_complete: true,
      })).toMatchObject({cleared: 1, pending: 1});
      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 11,
        message_ids: [],
        window_complete: true,
      })).toMatchObject({
        ignored_stale: true,
        event_id: 12,
        pending: 1,
      });
      expect(() => store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_2",
        event_id: 13,
        message_ids: [],
        window_complete: true,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_subscriber_rebound"}));
      expect(store.listNotifications(scope).map((item) => [item.message_id, item.state]))
        .toEqual([["msg_1", "cleared"], ["msg_2", "pending"]]);

      const database = new Database(paths.runtimeWakeDatabase, {readonly: true});
      try {
        const columns = database
          .prepare("PRAGMA table_info(runtime_wake_notifications)")
          .all() as Array<{name: string}>;
        expect(columns.map((column) => column.name)).not.toEqual(
          expect.arrayContaining(["body", "payload", "message_json"]),
        );
      } finally {
        database.close();
      }
    } finally {
      store.close();
    }
  });

  it("claims, retries, expires, and completes coalesced notifications atomically", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let current = new Date("2026-08-08T06:00:00Z");
    let claimSequence = 0;
    const processTokens = new Map<number, string>([
      [1001, "owner_1001"],
      [1002, "owner_1002"],
    ]);
    const unknownPids = new Set<number>();
    const store = openRuntimeWakeStore({
      paths,
      now: () => current,
      processId: 1001,
      ownerProcessToken: "owner_1001",
      processIdentityToken: (pid) => processTokens.get(pid) ?? null,
      processExists: (pid) => unknownPids.has(pid) ? null : processTokens.has(pid),
      makeClaimId: () => `wake_${String(++claimSequence)}`,
    });
    const competingStore = openRuntimeWakeStore({
      paths,
      now: () => current,
      processId: 1002,
      ownerProcessToken: "owner_1002",
      processIdentityToken: (pid) => processTokens.get(pid) ?? null,
      processExists: (pid) => unknownPids.has(pid) ? null : processTokens.has(pid),
      makeClaimId: () => "competing_claim",
    });
    try {
      store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 10,
        message_ids: ["msg_1", "msg_2"],
        window_complete: true,
      });
      const first = store.claimPending({...scope, claim_ttl_seconds: 10});
      expect(first).toMatchObject({
        claim_id: "wake_1",
        notifications: [
          expect.objectContaining({message_id: "msg_1", state: "claimed", attempt_count: 1}),
          expect.objectContaining({message_id: "msg_2", state: "claimed", attempt_count: 1}),
        ],
      });
      expect(store.renewClaim({
        ...scope,
        claim_id: "wake_1",
        target_generation: 1,
        claim_ttl_seconds: 30,
      }).claim_expires_at).toBe(new Date("2026-08-08T06:00:30Z").getTime() / 1_000);
      expect(store.claimPending(scope)).toBeNull();
      expect(competingStore.claimPending(scope)).toBeNull();
      expect(store.completeClaim(scope, "wake_1", 1)).toBe(2);
      expect(store.listNotifications(scope, ["delivered"])).toHaveLength(2);

      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 11,
        message_ids: ["msg_1", "msg_2", "msg_3"],
        window_complete: true,
      });
      expect(store.claimPending({...scope, claim_ttl_seconds: 10})?.claim_id).toBe("wake_2");
      expect(store.failClaim({
        ...scope,
        claim_id: "wake_2",
        target_generation: 1,
        error_code: "MODEL-OFFLINE",
        retry_after_seconds: 5,
        max_attempts: 2,
      })).toEqual({pending: 1, failed: 0});
      expect(store.claimPending(scope)).toBeNull();

      current = new Date("2026-08-08T06:00:06Z");
      expect(store.claimPending({...scope, claim_ttl_seconds: 10})?.claim_id).toBe("wake_3");
      expect(store.failClaim({
        ...scope,
        claim_id: "wake_3",
        target_generation: 1,
        error_code: "model_offline",
        max_attempts: 2,
      })).toEqual({pending: 0, failed: 1});
      expect(store.listNotifications(scope, ["failed"])[0]).toMatchObject({
        message_id: "msg_3",
        attempt_count: 2,
        last_error_code: "model_offline",
      });

      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 12,
        message_ids: ["msg_1", "msg_2", "msg_3", "msg_4"],
        window_complete: true,
      });
      const fourth = store.claimPending({...scope, claim_ttl_seconds: 10});
      expect(fourth?.claim_id).toBe("wake_4");
      processTokens.set(3001, "child_3001");
      store.attachClaimProcess({
        ...scope,
        claim_id: "wake_4",
        target_generation: 1,
        child_pid: 3001,
      });
      current = new Date("2026-08-08T06:00:17Z");
      expect(competingStore.claimPending({...scope, claim_ttl_seconds: 10})).toBeNull();
      processTokens.delete(1001);
      expect(competingStore.claimPending({...scope, claim_ttl_seconds: 10})).toBeNull();
      processTokens.delete(3001);
      unknownPids.add(3001);
      expect(competingStore.claimPending({...scope, claim_ttl_seconds: 10})).toBeNull();
      unknownPids.delete(3001);
      const reclaimed = competingStore.claimPending({...scope, claim_ttl_seconds: 10});
      expect(reclaimed).toMatchObject({
        claim_id: "competing_claim",
        notifications: [expect.objectContaining({
          message_id: "msg_4",
          attempt_count: 2,
          last_error_code: "runtime_wake_claim_expired",
        })],
      });
      competingStore.completeClaim(scope, "competing_claim", 1);

      processTokens.set(1001, "owner_1001");
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 13,
        message_ids: ["msg_1", "msg_2", "msg_3", "msg_4", "msg_5"],
        window_complete: true,
      });
      expect(store.claimPending({...scope, claim_ttl_seconds: 10})?.claim_id).toBe("wake_5");
      current = new Date("2026-08-08T06:00:28Z");
      expect(competingStore.claimPending({...scope, claim_ttl_seconds: 10})).toMatchObject({
        claim_id: "competing_claim",
        notifications: [expect.objectContaining({message_id: "msg_5", attempt_count: 2})],
      });
    } finally {
      store.close();
      competingStore.close();
    }
  });

  it("settles a recorded execution after its owner exits without reclaiming it", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let current = new Date("2026-08-08T06:00:00Z");
    const processTokens = new Map<number, string>([
      [1001, "owner_1001"],
      [1002, "owner_1002"],
      [2001, "child_2001"],
    ]);
    const first = openRuntimeWakeStore({
      paths,
      now: () => current,
      processId: 1001,
      ownerProcessToken: "owner_1001",
      processIdentityToken: (pid) => processTokens.get(pid) ?? null,
      processExists: (pid) => processTokens.has(pid),
      makeClaimId: () => "executed_claim",
    });
    const recovering = openRuntimeWakeStore({
      paths,
      now: () => current,
      processId: 1002,
      ownerProcessToken: "owner_1002",
      processIdentityToken: (pid) => processTokens.get(pid) ?? null,
      processExists: (pid) => processTokens.has(pid),
      makeClaimId: () => "must_not_be_claimed",
    });
    try {
      first.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      first.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_1"],
        window_complete: true,
      });
      expect(first.claimPending({...scope, claim_ttl_seconds: 10})).toMatchObject({
        claim_id: "executed_claim",
      });
      first.attachClaimProcess({
        ...scope,
        claim_id: "executed_claim",
        target_generation: 1,
        child_pid: 2001,
      });
      expect(first.recordClaimExecuted(scope, "executed_claim", 1)).toBe(1);
      expect(first.listNotifications(scope)[0]).toMatchObject({
        state: "claimed",
        executed_at: "2026-08-08T06:00:00Z",
      });
      expect(() => first.failClaim({
        ...scope,
        claim_id: "executed_claim",
        target_generation: 1,
        error_code: "simulated_cleanup_failure",
        retry_after_seconds: 0,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_claim_lost"}));
      expect(first.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
        enabled: false,
      })).toMatchObject({enabled: false, generation: 2});

      processTokens.delete(1001);
      current = new Date("2026-08-08T06:00:11Z");
      expect(recovering.claimPending(scope)).toBeNull();
      expect(recovering.listNotifications(scope)[0]?.state).toBe("claimed");

      processTokens.delete(2001);
      expect(recovering.claimPending(scope)).toBeNull();
      expect(recovering.listNotifications(scope)[0]).toMatchObject({
        state: "delivered",
        attempt_count: 1,
        executed_at: "2026-08-08T06:00:00Z",
        delivered_at: "2026-08-08T06:00:11Z",
      });
    } finally {
      first.close();
      recovering.close();
    }
  });

  it("uses the claimed batch as a cross-process scope lock and reclaims a dead owner", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const current = new Date("2026-08-08T06:00:00Z");
    const processTokens = new Map<number, string>([
      [1001, "owner_1001"],
      [1002, "owner_1002"],
    ]);
    const first = openRuntimeWakeStore({
      paths,
      now: () => current,
      processId: 1001,
      ownerProcessToken: "owner_1001",
      processIdentityToken: (pid) => processTokens.get(pid) ?? null,
      processExists: (pid) => processTokens.has(pid),
      makeClaimId: () => "first_claim",
    });
    let competingSequence = 0;
    const competing = openRuntimeWakeStore({
      paths,
      now: () => current,
      processId: 1002,
      ownerProcessToken: "owner_1002",
      processIdentityToken: (pid) => processTokens.get(pid) ?? null,
      processExists: (pid) => processTokens.has(pid),
      makeClaimId: () => `competing_${String(++competingSequence)}`,
    });
    try {
      first.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      first.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: Array.from({length: 101}, (_, index) => `msg_${String(index + 1)}`),
        window_complete: true,
      });
      expect(first.claimPending({...scope, limit: 100, claim_ttl_seconds: 3_600}))
        .toMatchObject({claim_id: "first_claim", notifications: {length: 100}});
      expect(first.listNotifications(scope, ["pending"])).toHaveLength(1);
      expect(competing.claimPending(scope)).toBeNull();

      processTokens.delete(1001);
      const reclaimed = competing.claimPending({...scope, limit: 100});
      expect(reclaimed).toMatchObject({claim_id: "competing_1", notifications: {length: 100}});
      competing.completeClaim(scope, "competing_1", 1);
      const remainder = competing.claimPending(scope);
      expect(remainder).toMatchObject({claim_id: "competing_2", notifications: {length: 1}});
      competing.completeClaim(scope, "competing_2", 1);
      expect(competing.listNotifications(scope, ["delivered"])).toHaveLength(101);
    } finally {
      first.close();
      competing.close();
    }
  });

  it("fences claims when a target is changed, disabled, or removed", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeWakeStore({
      paths,
      processId: 1001,
      ownerProcessToken: "owner_1001",
      processIdentityToken: (pid) => pid === 1001 ? "owner_1001" : null,
      processExists: (pid) => pid === 1001,
      makeClaimId: () => "claim_1",
    });
    const target = {
      ...scope,
      agent_id: "agent_1",
      runtime: "codex" as const,
      workspace: "/workspace/project",
    };
    try {
      expect(store.upsertTarget(target).generation).toBe(1);
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_1"],
        window_complete: true,
      });
      expect(store.claimPending(scope)).toMatchObject({
        claim_id: "claim_1",
        target_generation: 1,
      });
      expect(store.upsertTarget(target).generation).toBe(2);
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "claimed",
        cancel_requested: true,
      });
      expect(() => store.completeClaim(scope, "claim_1", 1))
        .toThrowError(expect.objectContaining({code: "runtime_wake_claim_lost"}));
      expect(store.failClaim({
        ...scope,
        claim_id: "claim_1",
        target_generation: 1,
        error_code: "runtime_wake_target_changed",
        retry_after_seconds: 0,
      })).toEqual({pending: 1, failed: 0});
      expect(store.claimPending(scope)).toMatchObject({target_generation: 2});
      expect(store.upsertTarget({...target, enabled: false}).generation).toBe(3);
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "claimed",
        cancel_requested: true,
      });
      expect(store.failClaim({
        ...scope,
        claim_id: "claim_1",
        target_generation: 2,
        error_code: "runtime_wake_target_disabled",
      })).toEqual({pending: 0, failed: 0});
      expect(store.claimPending(scope)).toBeNull();
      expect(store.listNotifications(scope)[0]?.state).toBe("cleared");
      expect(store.removeTarget({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.getTarget(scope)).toBeNull();
    } finally {
      store.close();
    }
  });

  it("keeps removed subscriptions tombstoned until explicitly restored", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeWakeStore({paths});
    try {
      store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_1"],
        window_complete: true,
      });
      expect(store.beginActivation({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.removeTarget({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.completeActivation({...scope, agent_id: "agent_1"})).toBe(false);
      expect(store.listNotifications(scope)).toEqual([
        expect.objectContaining({message_id: "msg_1", state: "cleared"}),
      ]);

      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 2,
        message_ids: ["msg_1", "msg_2"],
        window_complete: true,
      })).toMatchObject({inserted: 0, reactivated: 0, pending: 0, event_id: 2});
      expect(store.listNotifications(scope)).toHaveLength(1);
      expect(() => store.restoreReconciliation({...scope, agent_id: "agent_2"}))
        .toThrowError(expect.objectContaining({code: "runtime_wake_subscriber_rebound"}));
      expect(store.restoreReconciliation({...scope, agent_id: "agent_1"})).toBe(true);

      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 3,
        message_ids: ["msg_1", "msg_2"],
        window_complete: true,
      })).toMatchObject({inserted: 1, reactivated: 1, pending: 2, event_id: 3});
      expect(store.listNotifications(scope).map((notification) => notification.state))
        .toEqual(["pending", "pending"]);
    } finally {
      store.close();
    }
  });

  it("binds a removal tombstone before the first reconciliation", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeWakeStore({paths});
    try {
      store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      expect(store.removeTarget({...scope, agent_id: "agent_1"})).toBe(true);

      expect(() => store.restoreReconciliation({...scope, agent_id: "agent_2"}))
        .toThrowError(expect.objectContaining({code: "runtime_wake_subscriber_rebound"}));
      expect(() => store.beginActivation({...scope, agent_id: "agent_2"}))
        .toThrowError(expect.objectContaining({code: "runtime_wake_subscriber_rebound"}));
      expect(() => store.upsertTarget({
        ...scope,
        agent_id: "agent_2",
        runtime: "codex",
        workspace: "/workspace/project",
      })).toThrowError(expect.objectContaining({code: "runtime_wake_subscriber_rebound"}));
      expect(() => store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_2",
        event_id: 1,
        message_ids: ["msg_2"],
        window_complete: true,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_subscriber_rebound"}));
      expect(store.listNotifications(scope)).toEqual([]);

      expect(store.restoreReconciliation({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_1"],
        window_complete: true,
      })).toMatchObject({inserted: 1, pending: 1});
    } finally {
      store.close();
    }
  });

  it("collects unread attention but blocks claims during an interrupted activation", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeWakeStore({
      paths,
      makeClaimId: () => "claim_after_activation",
    });
    try {
      expect(store.beginActivation({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.beginActivation({...scope, agent_id: "agent_1"})).toBe(false);
      expect(store.getActivation(scope)).toMatchObject({
        ...scope,
        agent_id: "agent_1",
        started_at: expect.any(String),
      });
      expect(store.listActivations()).toEqual([store.getActivation(scope)]);
      store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      expect(store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_during_activation"],
        window_complete: true,
      })).toMatchObject({inserted: 1, pending: 1});
      expect(store.claimPending(scope)).toBeNull();
      expect(store.getAgentBinding(scope)).toBe("agent_1");

      expect(store.completeActivation({...scope, agent_id: "agent_1"})).toBe(true);
      expect(store.getActivation(scope)).toBeNull();
      expect(store.claimPending(scope)).toMatchObject({
        claim_id: "claim_after_activation",
        notifications: [expect.objectContaining({message_id: "msg_during_activation"})],
      });
    } finally {
      store.close();
    }
  });

  it("rechecks target generation after a competing writer commits", async () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeWakeStore({
      paths,
      processId: 1001,
      ownerProcessToken: "owner_1001",
      processIdentityToken: (pid) => pid === 1001 ? "owner_1001" : null,
      processExists: (pid) => pid === 1001,
      makeClaimId: () => "claim_1",
    });
    try {
      store.upsertTarget({
        ...scope,
        agent_id: "agent_1",
        runtime: "codex",
        workspace: "/workspace/project",
      });
      store.reconcileUnreadMessages({
        ...scope,
        agent_id: "agent_1",
        event_id: 1,
        message_ids: ["msg_1"],
        window_complete: true,
      });
      expect(store.claimPending(scope)).toMatchObject({
        claim_id: "claim_1",
        target_generation: 1,
      });

      const source = `
        const Database = require("better-sqlite3");
        const {parentPort, workerData} = require("node:worker_threads");
        const database = new Database(workerData.path, {timeout: 5000});
        database.pragma("busy_timeout = 5000");
        database.exec("BEGIN IMMEDIATE");
        database.prepare(
          "UPDATE runtime_wake_targets SET enabled = 0, generation = generation + 1 " +
          "WHERE remote_name = ? AND project_id = ? AND subscriber_id = ?"
        ).run("default", "commons-team", "subscriber_1");
        database.prepare(
          "UPDATE runtime_wake_notifications SET cancel_requested = 1 " +
          "WHERE remote_name = ? AND project_id = ? AND subscriber_id = ? AND state = 'claimed'"
        ).run("default", "commons-team", "subscriber_1");
        parentPort.postMessage("staged");
        setTimeout(() => {
          database.exec("COMMIT");
          database.close();
          parentPort.postMessage("committed");
        }, 200);
      `;
      const worker = new Worker(source, {
        eval: true,
        workerData: {path: paths.runtimeWakeDatabase},
      });
      const staged = new Promise<void>((resolve, reject) => {
        worker.on("message", (message: string) => {
          if (message === "staged") resolve();
        });
        worker.once("error", reject);
      });
      const completed = workerResult<string>(worker);
      await staged;

      expect(() => store.completeClaim(scope, "claim_1", 1))
        .toThrowError(expect.objectContaining({code: "runtime_wake_claim_lost"}));
      expect(await completed).toBe("committed");
      expect(store.getTarget(scope)).toMatchObject({enabled: false, generation: 2});
      expect(store.listNotifications(scope)[0]).toMatchObject({
        state: "claimed",
        cancel_requested: true,
      });
    } finally {
      store.close();
    }
  });

  it("fences session resume owners and refuses to reclaim a live child", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let current = new Date("2026-08-08T06:00:00Z");
    const processTokens = new Map<number, string>([
      [1001, "owner_1001"],
      [1002, "owner_1002"],
    ]);
    const unknownPids = new Set<number>();
    let lockSequence = 0;
    const options = {
      paths,
      now: () => current,
      processIdentityToken: (pid: number) => processTokens.get(pid) ?? null,
      processExists: (pid: number) => unknownPids.has(pid) ? null : processTokens.has(pid),
    };
    const firstStore = openRuntimeWakeStore({
      ...options,
      processId: 1001,
      ownerProcessToken: "owner_1001",
      makeLockId: () => `lock_${String(++lockSequence)}`,
    });
    const secondStore = openRuntimeWakeStore({
      ...options,
      processId: 1002,
      ownerProcessToken: "owner_1002",
      makeLockId: () => `lock_${String(++lockSequence)}`,
    });
    try {
      expect(() => firstStore.acquireSessionLock({
        runtime: "codex",
        session_id: "too_short",
        ttl_seconds: 1,
      })).toThrowError(expect.objectContaining({code: "invalid_runtime_wake_state"}));
      const first = firstStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
        ttl_seconds: 30,
      });
      expect(first).toMatchObject({lock_id: "lock_1", fencing_epoch: 1, owner_pid: 1001});
      expect(() => secondStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
        ttl_seconds: 30,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_session_busy"}));

      current = new Date("2026-08-08T06:00:06Z");
      firstStore.renewSessionLock({
        runtime: "codex",
        session_id: "session_1",
        lock_id: first.lock_id!,
        fencing_epoch: first.fencing_epoch,
        ttl_seconds: 30,
      });
      current = new Date("2026-08-08T06:00:11Z");
      expect(() => secondStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
        ttl_seconds: 30,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_session_busy"}));

      processTokens.set(2001, "child_2001");
      firstStore.attachSessionProcess({
        runtime: "codex",
        session_id: "session_1",
        lock_id: first.lock_id!,
        fencing_epoch: first.fencing_epoch,
        child_pid: 2001,
      });
      processTokens.delete(1001);
      current = new Date("2026-08-08T06:00:37Z");
      expect(() => secondStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
        ttl_seconds: 30,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_session_busy"}));

      processTokens.delete(2001);
      unknownPids.add(2001);
      expect(() => secondStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
        ttl_seconds: 30,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_session_busy"}));
      unknownPids.delete(2001);
      processTokens.set(2001, "reused_pid_2001");
      const second = secondStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
        ttl_seconds: 30,
      });
      expect(second).toMatchObject({lock_id: "lock_2", fencing_epoch: 2, owner_pid: 1002});
      expect(() => firstStore.releaseSessionLock({
        runtime: "codex",
        session_id: "session_1",
        lock_id: first.lock_id!,
        fencing_epoch: first.fencing_epoch,
      })).toThrowError(expect.objectContaining({code: "runtime_wake_session_lock_lost"}));

      processTokens.set(2002, "child_2002");
      secondStore.attachSessionProcess({
        runtime: "codex",
        session_id: "session_1",
        lock_id: second.lock_id!,
        fencing_epoch: second.fencing_epoch,
        child_pid: 2002,
      });
      expect(secondStore.renewSessionLock({
        runtime: "codex",
        session_id: "session_1",
        lock_id: second.lock_id!,
        fencing_epoch: second.fencing_epoch,
        ttl_seconds: 30,
      }).expires_at).toBe(new Date("2026-08-08T06:01:07Z").getTime() / 1_000);
      expect(secondStore.releaseSessionLock({
        runtime: "codex",
        session_id: "session_1",
        lock_id: second.lock_id!,
        fencing_epoch: second.fencing_epoch,
      })).toMatchObject({state: "released", fencing_epoch: 2, lock_id: null});
      expect(secondStore.acquireSessionLock({
        runtime: "codex",
        session_id: "session_1",
      })).toMatchObject({fencing_epoch: 3});

      firstStore.acquireSessionLock({
        runtime: "claude-code",
        session_id: "lost_loop",
        ttl_seconds: 30,
      });
      current = new Date("2026-08-08T06:01:08Z");
      expect(secondStore.acquireSessionLock({
        runtime: "claude-code",
        session_id: "lost_loop",
        ttl_seconds: 30,
      })).toMatchObject({fencing_epoch: 2, owner_pid: 1002});
    } finally {
      firstStore.close();
      secondStore.close();
    }
  });
});
