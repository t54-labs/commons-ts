import Database from "better-sqlite3";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {PolicyDenied} from "../src/contracts/index.js";
import {openLocalStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-local-resource-lease-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("local resource and lease storage", () => {
  it("resolves aliases before applying lease mode conflicts", () => {
    const root = makeTemporaryDirectory();
    let leaseSequence = 0;
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T04:10:00Z"),
      nowSeconds: () => 1_786_000_000,
      makeId: (prefix) => `${prefix}_${String(++leaseSequence).padStart(16, "0")}`,
    });

    const alias = store.addResourceAlias(" Staging ", "ENV:fixture/staging");
    expect(alias.alias).toEqual({alias: "staging", canonical_id: "env:fixture/staging"});
    expect(alias.resource).toMatchObject({
      resource_id: "ENV:fixture/staging",
      canonical_id: "env:fixture/staging",
      fencing_epoch: 0,
    });
    expect(alias.audits).toEqual([
      expect.objectContaining({event_type: "resource.alias_added", resource_id: "ENV:fixture/staging"}),
    ]);
    expect(() => store.addResourceAlias("staging", "env:fixture/another")).toThrowError(
      expect.objectContaining({code: "resource_alias_conflict"}),
    );

    const granted = store.acquireLease({
      resourceId: "env:fixture/staging",
      mode: "write",
      ttl: "30m",
      holderAgentId: "agent_a",
      reason: "deploy",
    });
    expect(granted.ok).toBe(true);
    if (!granted.ok) throw granted.error;
    expect(granted.lease).toMatchObject({
      lease_id: "lease_0000000000000001",
      resource_id: "env:fixture/staging",
      canonical_resource_id: "env:fixture/staging",
      mode: "write",
      holder_agent_id: "agent_a",
      state: "active",
      fencing_epoch: 1,
      expires_at: 1_786_001_800,
    });

    const denied = store.acquireLease({
      resourceId: "STAGING",
      mode: "exclusive",
      holderAgentId: "agent_b",
    });
    expect(denied.ok).toBe(false);
    if (denied.ok) throw new Error("expected a conflict");
    expect(denied.error).toBeInstanceOf(PolicyDenied);
    expect(denied.error).toMatchObject({
      code: "policy_denied",
      source: "commons-policy",
      details: {
        holder_agent_id: "agent_a",
        holder_lease_id: granted.lease.lease_id,
        safe_next_actions: expect.arrayContaining([
          expect.stringMatching(/commons msg send agent_a .*--sender agent_b/),
          "commons lease conflicts STAGING --mode exclusive",
        ]),
      },
    });
    expect(denied.audits).toEqual([
      expect.objectContaining({event_type: "lease.denied", actor_agent_id: "agent_b"}),
    ]);

    expect(store.leaseConflicts("staging", "exclusive").value).toEqual({
      resource_id: "staging",
      mode: "exclusive",
      conflicts: [expect.objectContaining({lease_id: granted.lease.lease_id})],
    });
    expect(store.listResources()).toEqual([
      expect.objectContaining({canonical_id: "env:fixture/staging", fencing_epoch: 1}),
    ]);
    expect(store.showResource("staging")).toMatchObject({
      canonical_id: "env:fixture/staging",
      aliases: [{alias: "staging", canonical_id: "env:fixture/staging"}],
      leases: [expect.objectContaining({lease_id: granted.lease.lease_id})],
    });
    const verification = new Database(store.path, {readonly: true});
    expect(
      verification.prepare("SELECT event_type FROM audit_events ORDER BY event_id").pluck().all(),
    ).toEqual(["resource.alias_added", "lease.granted", "lease.denied"]);
    expect(verification.prepare("SELECT COUNT(*) FROM event_outbox").pluck().get()).toBe(3);
    verification.close();
    store.close();
  });

  it("does not let a late alias bypass existing ownership", () => {
    const root = makeTemporaryDirectory();
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T04:20:00Z"),
      nowSeconds: () => 1_786_000_000,
      makeId: () => "lease_0000000000000001",
    });
    const acquired = store.acquireLease({
      resourceId: "staging",
      mode: "exclusive",
      holderAgentId: "agent_a",
    });
    if (!acquired.ok) throw acquired.error;

    expect(() => store.addResourceAlias("staging", "env:fixture/staging")).toThrowError(
      expect.objectContaining({
        code: "resource_alias_conflict",
        details: expect.objectContaining({active_lease_ids: [acquired.lease.lease_id]}),
      }),
    );
    expect(store.showResource("staging")).toMatchObject({
      canonical_id: "staging",
      aliases: [],
      leases: [expect.objectContaining({lease_id: acquired.lease.lease_id})],
    });
    store.close();
  });

  it("does not orphan aliases that already point at a canonical resource", () => {
    const root = makeTemporaryDirectory();
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T04:20:00Z"),
      nowSeconds: () => 1_786_000_000,
    });
    store.addResourceAlias("short", "env:fixture/original");

    expect(() =>
      store.addResourceAlias("env:fixture/original", "env:fixture/replacement"),
    ).toThrowError(
      expect.objectContaining({
        code: "resource_alias_conflict",
        details: expect.objectContaining({dependent_aliases: ["short"]}),
      }),
    );
    expect(store.showResource("short")).toMatchObject({
      canonical_id: "env:fixture/original",
      aliases: [{alias: "short", canonical_id: "env:fixture/original"}],
    });
    store.close();
  });

  it("renews, releases, and force-releases with fencing and durable audit", () => {
    const root = makeTemporaryDirectory();
    let nowSeconds = 1_786_000_000;
    let leaseSequence = 0;
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date(nowSeconds * 1_000),
      nowSeconds: () => nowSeconds,
      makeId: (prefix) => `${prefix}_${String(++leaseSequence).padStart(16, "0")}`,
    });
    const granted = store.acquireLease({
      resourceId: "db:fixture/staging",
      mode: "exclusive",
      ttl: "1m",
      holderAgentId: "agent_a",
    });
    if (!granted.ok) throw granted.error;

    expect(() =>
      store.renewLease(granted.lease.lease_id, {
        ttl: "2h",
        holderAgentId: "agent_a",
        fencingEpoch: granted.lease.fencing_epoch + 1,
      }),
    ).toThrowError(expect.objectContaining({code: "stale_fencing_epoch"}));
    nowSeconds += 30;
    const renewed = store.renewLease(granted.lease.lease_id, {
      ttl: "2h",
      holderAgentId: "agent_a",
      fencingEpoch: granted.lease.fencing_epoch,
    });
    expect(renewed.ok).toBe(true);
    if (!renewed.ok) throw renewed.error;
    expect(renewed.lease).toMatchObject({expires_at: nowSeconds + 7_200, fencing_epoch: 1});
    expect(renewed.audits).toEqual([
      expect.objectContaining({event_type: "lease.renewed", actor_agent_id: "agent_a"}),
    ]);

    nowSeconds -= 3_600;
    const preserved = store.renewLease(granted.lease.lease_id, {
      ttl: "1m",
      holderAgentId: "agent_a",
      fencingEpoch: granted.lease.fencing_epoch,
    });
    expect(preserved.ok).toBe(true);
    if (!preserved.ok) throw preserved.error;
    expect(preserved.lease.expires_at).toBe(renewed.lease.expires_at);
    expect(preserved.audits).toEqual([
      expect.objectContaining({
        event_type: "lease.renewed",
        actor_agent_id: "agent_a",
        payload: expect.objectContaining({
          previous_expires_at: renewed.lease.expires_at,
          requested_expires_at: nowSeconds + 60,
          expires_at: renewed.lease.expires_at,
          expiry_preserved: true,
        }),
      }),
    ]);
    nowSeconds += 3_600;

    expect(() =>
      store.releaseLease(granted.lease.lease_id, {
        holderAgentId: "agent_b",
        fencingEpoch: granted.lease.fencing_epoch,
      }),
    ).toThrowError(expect.objectContaining({code: "policy_denied"}));
    const released = store.releaseLease(granted.lease.lease_id, {
      holderAgentId: "agent_a",
      fencingEpoch: granted.lease.fencing_epoch,
    });
    expect(released.lease).toMatchObject({state: "released", released_at: expect.any(String)});
    expect(released.audits).toEqual([
      expect.objectContaining({event_type: "lease.released", actor_agent_id: "agent_a"}),
    ]);
    const releasedAgain = store.releaseLease(granted.lease.lease_id, {
      holderAgentId: "agent_a",
      fencingEpoch: granted.lease.fencing_epoch,
    });
    expect(releasedAgain.lease).toEqual(released.lease);
    expect(releasedAgain.audits).toEqual([]);

    const successor = store.acquireLease({
      resourceId: "DB:fixture/staging",
      mode: "exclusive",
      holderAgentId: "agent_b",
    });
    if (!successor.ok) throw successor.error;
    expect(successor.lease.fencing_epoch).toBe(2);
    const forced = store.forceReleaseLease(successor.lease.lease_id, {
      reason: "holder process crashed",
      actorAgentId: "agent_operator",
    });
    expect(forced.lease.state).toBe("force_released");
    expect(forced.audits).toEqual([
      expect.objectContaining({
        event_type: "lease.force_released",
        actor_agent_id: "agent_operator",
        payload: {lease_id: successor.lease.lease_id, reason: "holder process crashed"},
      }),
    ]);
    expect(() =>
      store.releaseLease(successor.lease.lease_id, {
        holderAgentId: "agent_b",
        fencingEpoch: successor.lease.fencing_epoch,
      }),
    ).toThrowError(expect.objectContaining({code: "inactive_lease"}));
    expect(store.listLeases(true)).toEqual([]);
    expect(store.listLeases()).toHaveLength(2);
    store.close();
  });

  it("materializes expiry before rejecting renewal", () => {
    const root = makeTemporaryDirectory();
    let nowSeconds = 1_786_000_000;
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date(nowSeconds * 1_000),
      nowSeconds: () => nowSeconds,
      makeId: () => "lease_0000000000000001",
    });
    const acquired = store.acquireLease({
      resourceId: "server:fixture/staging",
      mode: "exclusive",
      ttl: "1m",
      holderAgentId: "agent_a",
    });
    if (!acquired.ok) throw acquired.error;
    nowSeconds += 61;

    const renewal = store.renewLease(acquired.lease.lease_id, {
      ttl: "2h",
      holderAgentId: "agent_a",
      fencingEpoch: acquired.lease.fencing_epoch,
    });
    expect(renewal.ok).toBe(false);
    if (renewal.ok) throw new Error("expected inactive lease denial");
    expect(renewal.error).toMatchObject({code: "inactive_lease", details: {state: "expired"}});
    expect(renewal.audits).toEqual([
      expect.objectContaining({event_type: "lease.expired", actor_agent_id: "agent_a"}),
    ]);
    expect(store.listLeases()).toEqual([
      expect.objectContaining({lease_id: acquired.lease.lease_id, state: "expired"}),
    ]);
    store.close();
  });

  it("materializes expiry consistently across list, resource, and status reads", () => {
    const root = makeTemporaryDirectory();
    let nowSeconds = 1_786_000_000;
    let leaseSequence = 0;
    const store = openLocalStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date(nowSeconds * 1_000),
      nowSeconds: () => nowSeconds,
      makeId: (prefix) => `${prefix}_${String(++leaseSequence).padStart(16, "0")}`,
    });
    const first = store.acquireLease({
      resourceId: "server:fixture/list",
      mode: "exclusive",
      ttl: "1m",
      holderAgentId: "agent_a",
    });
    const second = store.acquireLease({
      resourceId: "server:fixture/status",
      mode: "exclusive",
      ttl: "1m",
      holderAgentId: "agent_b",
    });
    if (!first.ok) throw first.error;
    if (!second.ok) throw second.error;
    nowSeconds += 61;

    expect(store.listLeases(true)).toEqual([]);
    expect(store.showResource("server:fixture/list").leases).toEqual([
      expect.objectContaining({lease_id: first.lease.lease_id, state: "expired"}),
    ]);
    expect(store.currentStatus("test").active_leases).toEqual([]);
    expect(store.listLeases()).toEqual([
      expect.objectContaining({lease_id: second.lease.lease_id, state: "expired"}),
      expect.objectContaining({lease_id: first.lease.lease_id, state: "expired"}),
    ]);
    const verification = new Database(store.path, {readonly: true});
    expect(
      verification
        .prepare("SELECT event_type FROM audit_events WHERE event_type = 'lease.expired' ORDER BY event_id")
        .pluck()
        .all(),
    ).toEqual(["lease.expired", "lease.expired"]);
    verification.close();
    store.close();
  });
});
