import {fork, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];
const raceWorkerPath = fileURLToPath(
  new URL("fixtures/relay-lease-race-worker.mjs", import.meta.url),
);
const storageModuleUrl = new URL("../dist/storage/index.js", import.meta.url).href;
const configModuleUrl = new URL("../dist/config/index.js", import.meta.url).href;

interface LeaseRaceResult {
  type: "result";
  outcome: "acquired" | "denied";
  agentId: string;
  leaseId?: string;
  fencingEpoch?: number;
  code?: string;
}

interface LeaseRaceWorker {
  process: ChildProcess;
  ready: Promise<void>;
  result: Promise<LeaseRaceResult>;
  exited: Promise<void>;
}

function startLeaseRaceWorker(
  home: string,
  projectId: string,
  agentId: string,
): LeaseRaceWorker {
  const child = fork(
    raceWorkerPath,
    [storageModuleUrl, configModuleUrl, home, projectId, agentId],
    {stdio: ["ignore", "ignore", "pipe", "ipc"]},
  );
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const stderr: string[] = [];
  let readyReceived = false;
  let resultReceived = false;
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => stderr.push(chunk));
  const result = new Promise<LeaseRaceResult>((resolve, reject) => {
    child.on("message", (message: unknown) => {
      if (!message || typeof message !== "object") return;
      if ((message as {type?: unknown}).type === "ready") {
        readyReceived = true;
        resolveReady();
      }
      if ((message as {type?: unknown}).type === "result") {
        resultReceived = true;
        resolve(message as LeaseRaceResult);
      }
    });
    child.once("error", (error) => {
      rejectReady(error);
      reject(error);
    });
    child.once("exit", (code) => {
      if (code === 0 && readyReceived && resultReceived) return;
      const error = new Error(
        `lease race worker ${agentId} exited before completing (${code}): ${stderr.join("").trim()}`,
      );
      rejectReady(error);
      reject(error);
    });
  });
  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`lease race worker ${agentId} exited with ${code}`));
    });
  });
  void ready.catch(() => undefined);
  void result.catch(() => undefined);
  void exited.catch(() => undefined);
  return {process: child, ready, result, exited};
}

async function stopLeaseRaceWorkers(workers: readonly LeaseRaceWorker[]): Promise<void> {
  for (const worker of workers) {
    if (worker.process.exitCode === null && worker.process.signalCode === null) {
      worker.process.kill("SIGKILL");
    }
  }
  await Promise.allSettled(workers.map((worker) => worker.exited));
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-relay-lease-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay leases", () => {
  it("coordinates compatible readers and rejects a conflicting writer on one canonical resource", () => {
    const root = makeTemporaryDirectory();
    let sequence = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T00:10:00Z"),
      nowSeconds: () => 1_786_000_200,
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      requireUserPrefix: false,
    });
    for (const agentId of ["writer", "observer", "contender"]) {
      store.registerAgent({project_id: "leases", agent_id: agentId, runtime: "codex"});
    }

    const writer = store.acquireLease({
      project_id: "leases",
      resource_id: "Deploy-Slot:Platform\\Staging/",
      holder_agent_id: "writer",
      mode: "write",
      ttl: "30m",
      reason: "deploy",
    });
    expect(writer).toMatchObject({
      resource_id: "Deploy-Slot:Platform\\Staging/",
      canonical_resource_id: "deploy-slot:platform/staging",
      mode: "write",
      state: "active",
      fencing_epoch: 1,
      expires_at: 1_786_002_000,
    });

    expect(
      store.acquireLease({
        project_id: "leases",
        resource_id: "deploy-slot:platform/staging",
        holder_agent_id: "observer",
        mode: "observe",
        ttl_seconds: 60,
      }),
    ).toMatchObject({mode: "observe", fencing_epoch: 1});

    expect(() =>
      store.acquireLease({
        project_id: "leases",
        resource_id: "deploy-slot:platform/staging",
        holder_agent_id: "contender",
        mode: "write",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "lease_conflict",
        details: expect.objectContaining({
          holder_agent_id: "writer",
          holder_lease_id: writer.lease_id,
          holder_fencing_epoch: 1,
          coordination_recipient: "writer",
        }),
      }),
    );
    expect(
      store.eventsAfter("leases", 0).filter((event) => event.event_type === "lease.denied"),
    ).toHaveLength(1);

    expect(store.listLeases("leases", true).map((lease) => lease.holder_agent_id)).toEqual([
      "writer",
      "observer",
    ]);
    store.close();
  });

  it("reports the first acquired conflicting holder when timestamps tie", () => {
    const root = makeTemporaryDirectory();
    const leaseIds = ["lease_ffffffffffffffff", "lease_0000000000000000"];
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T00:15:00Z"),
      makeId: (prefix) => leaseIds.shift() ?? `${prefix}_1111111111111111`,
      requireUserPrefix: false,
    });
    for (const agentId of ["first", "second", "contender"]) {
      store.registerAgent({project_id: "tie", agent_id: agentId, runtime: "codex"});
    }
    for (const agentId of ["first", "second"]) {
      store.acquireLease({
        project_id: "tie",
        resource_id: "path:shared/tie",
        holder_agent_id: agentId,
        mode: "observe",
      });
    }

    expect(() =>
      store.acquireLease({
        project_id: "tie",
        resource_id: "path:shared/tie",
        holder_agent_id: "contender",
        mode: "exclusive",
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "lease_conflict",
        details: expect.objectContaining({holder_agent_id: "first"}),
      }),
    );
    expect(store.listLeases("tie").map((lease) => lease.holder_agent_id)).toEqual([
      "first",
      "second",
    ]);
    store.close();
  });

  it("renews the current holder atomically without changing its lease id or fencing epoch", () => {
    const root = makeTemporaryDirectory();
    let clock = new Date("2026-08-06T00:20:00Z");
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => clock,
      nowSeconds: () => clock.getTime() / 1_000,
      requireUserPrefix: false,
    });
    store.registerAgent({project_id: "renewal", agent_id: "holder", runtime: "codex"});
    const acquired = store.acquireLease({
      project_id: "renewal",
      resource_id: "git-branch:commons/main",
      holder_agent_id: "holder",
      mode: "exclusive",
      ttl: "30m",
    });
    clock = new Date("2026-08-06T00:30:00Z");

    expect(() =>
      store.acquireLease({
        project_id: "renewal",
        resource_id: "git-branch:commons/main",
        holder_agent_id: "holder",
        mode: "exclusive",
        ttl_seconds: 7_200,
      }),
    ).toThrowError(
      expect.objectContaining({
        code: "lease_already_held",
        details: expect.objectContaining({
          same_holder: true,
          safe_next_actions: expect.arrayContaining([
            expect.stringMatching(
              new RegExp(`remote lease renew ${acquired.lease_id}.*--ttl 7200s`),
            ),
          ]),
        }),
      }),
    );
    expect(() =>
      store.renewLease(acquired.lease_id, {
        project_id: "renewal",
        holder_agent_id: "holder",
        ttl: "2h",
      }),
    ).toThrowError(expect.objectContaining({code: "fencing_epoch_required"}));
    expect(() =>
      store.renewLease(acquired.lease_id, {
        project_id: "renewal",
        holder_agent_id: "holder",
        fencing_epoch: acquired.fencing_epoch + 1,
        ttl: "2h",
      }),
    ).toThrowError(expect.objectContaining({code: "stale_fencing_epoch"}));
    expect(
      store.eventsAfter("renewal", 0).filter((event) => event.event_type === "lease.renewed"),
    ).toHaveLength(0);

    const renewed = store.renewLease(acquired.lease_id, {
      project_id: "renewal",
      holder_agent_id: "holder",
      fencing_epoch: acquired.fencing_epoch,
      ttl: "2h",
    });
    expect(renewed).toMatchObject({
      ok: true,
      lease_id: acquired.lease_id,
      fencing_epoch: acquired.fencing_epoch,
      previous_expires_at: acquired.expires_at,
      expires_at: clock.getTime() / 1_000 + 7_200,
      ttl_seconds: 7_200,
    });
    expect(store.listLeases("renewal")).toHaveLength(1);
    expect(
      store.eventsAfter("renewal", 0).filter((event) => event.event_type === "lease.renewed"),
    ).toHaveLength(1);

    clock = new Date("2026-08-05T23:30:00Z");
    const preserved = store.renewLease(acquired.lease_id, {
      project_id: "renewal",
      holder_agent_id: "holder",
      fencing_epoch: acquired.fencing_epoch,
      ttl: "1m",
    });
    expect(preserved).toMatchObject({
      ok: true,
      lease_id: acquired.lease_id,
      previous_expires_at: renewed.expires_at,
      expires_at: renewed.expires_at,
      ttl_seconds: 60,
    });
    expect(
      store.eventsAfter("renewal", 0).filter((event) => event.event_type === "lease.renewed"),
    ).toContainEqual(
      expect.objectContaining({
        payload: expect.objectContaining({
          previous_expires_at: renewed.expires_at,
          requested_expires_at: clock.getTime() / 1_000 + 60,
          expires_at: renewed.expires_at,
          expiry_preserved: true,
        }),
      }),
    );
    store.close();
  });

  it("requires the exact holder and fencing epoch for an idempotent release", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => new Date("2026-08-06T00:40:00Z"),
      nowSeconds: () => 1_786_010_400,
      requireUserPrefix: false,
    });
    for (const agentId of ["holder", "successor"]) {
      store.registerAgent({project_id: "release", agent_id: agentId, runtime: "codex"});
    }
    const acquired = store.acquireLease({
      project_id: "release",
      resource_id: "database:shared/staging",
      holder_agent_id: "holder",
      mode: "exclusive",
    });

    expect(() =>
      store.renewLease(acquired.lease_id, {
        project_id: "release",
        holder_agent_id: "holder",
        fencing_epoch: "",
      }),
    ).toThrowError(expect.objectContaining({code: "stale_fencing_epoch"}));
    expect(() =>
      store.releaseLease(acquired.lease_id, "successor", "release", acquired.fencing_epoch),
    ).toThrowError(expect.objectContaining({code: "policy_denied"}));
    expect(() =>
      store.releaseLease(acquired.lease_id, "holder", "release", acquired.fencing_epoch - 1),
    ).toThrowError(expect.objectContaining({code: "stale_fencing_epoch"}));
    expect(() => store.releaseLease(acquired.lease_id, "holder", "release")).toThrowError(
      expect.objectContaining({code: "fencing_epoch_required"}),
    );

    expect(
      store.releaseLease(acquired.lease_id, "holder", "release", acquired.fencing_epoch),
    ).toEqual({
      ok: true,
      lease_id: acquired.lease_id,
      state: "released",
      newly_released: true,
    });
    expect(
      store.releaseLease(acquired.lease_id, "holder", "release", acquired.fencing_epoch),
    ).toEqual({
      ok: true,
      lease_id: acquired.lease_id,
      state: "released",
      newly_released: false,
    });
    expect(
      store.eventsAfter("release", 0).filter((event) => event.event_type === "lease.released"),
    ).toHaveLength(1);
    expect(
      store.acquireLease({
        project_id: "release",
        resource_id: "database:shared/staging",
        holder_agent_id: "successor",
        mode: "exclusive",
      }),
    ).toMatchObject({fencing_epoch: acquired.fencing_epoch + 1});
    store.close();
  });

  it("expires stale ownership before renewal or successor acquisition", () => {
    const root = makeTemporaryDirectory();
    let clock = new Date("2026-08-06T00:50:00Z");
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => clock,
      nowSeconds: () => clock.getTime() / 1_000,
      requireUserPrefix: false,
    });
    for (const agentId of ["stale", "successor"]) {
      store.registerAgent({project_id: "expiry", agent_id: agentId, runtime: "codex"});
    }
    const stale = store.acquireLease({
      project_id: "expiry",
      resource_id: "server:api/staging",
      holder_agent_id: "stale",
      mode: "maintenance",
      ttl: "60s",
    });
    clock = new Date("2026-08-06T00:51:01Z");

    expect(() =>
      store.renewLease(stale.lease_id, {
        project_id: "expiry",
        holder_agent_id: "stale",
        fencing_epoch: stale.fencing_epoch,
        ttl: "30m",
      }),
    ).toThrowError(expect.objectContaining({code: "inactive_lease"}));
    expect(store.listLeases("expiry")).toEqual([
      expect.objectContaining({lease_id: stale.lease_id, state: "expired"}),
    ]);
    expect(store.listLeases("expiry", true)).toEqual([]);
    const successor = store.acquireLease({
      project_id: "expiry",
      resource_id: "server:api/staging",
      holder_agent_id: "successor",
      mode: "maintenance",
      ttl: "30m",
    });
    expect(successor.fencing_epoch).toBe(stale.fencing_epoch + 1);
    expect(store.eventsAfter("expiry", 0).map((event) => event.event_type)).toContain(
      "lease.expired",
    );
    store.close();
  });

  it("gives one winner when separate processes race for the same resource", async () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const setup = openRelayStore({paths, requireUserPrefix: false});
    setup.registerAgent({project_id: "process-race", agent_id: "first", runtime: "codex"});
    setup.registerAgent({
      project_id: "process-race",
      agent_id: "second",
      runtime: "claude-code",
    });
    setup.close();
    const workers = [
      startLeaseRaceWorker(paths.home, "process-race", "first"),
      startLeaseRaceWorker(paths.home, "process-race", "second"),
    ];

    try {
      await Promise.all(workers.map((worker) => worker.ready));
      for (const worker of workers) worker.process.send({type: "start"});
      const results = await Promise.all(workers.map((worker) => worker.result));
      await Promise.all(workers.map((worker) => worker.exited));

      expect(results.map((result) => result.outcome).toSorted()).toEqual(["acquired", "denied"]);
      expect(results.find((result) => result.outcome === "denied")).toMatchObject({
        code: "lease_conflict",
      });
      const winner = results.find((result) => result.outcome === "acquired")!;
      const verification = openRelayStore({paths, requireUserPrefix: false});
      try {
        expect(verification.listLeases("process-race", true)).toEqual([
          expect.objectContaining({
            lease_id: winner.leaseId,
            holder_agent_id: winner.agentId,
            fencing_epoch: 1,
          }),
        ]);
      } finally {
        verification.close();
      }
    } finally {
      await stopLeaseRaceWorkers(workers);
    }
  }, 15_000);

  it("rejects malformed lease requests before changing ownership", () => {
    const root = makeTemporaryDirectory();
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      requireUserPrefix: false,
    });
    store.registerAgent({project_id: "validation", agent_id: "known", runtime: "codex"});

    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: {namespace: "path", target: "valid"},
        holder_agent_id: "known",
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_field_type"}));
    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: "path:valid",
        holder_agent_id: 42,
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_field_type"}));
    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: "path:valid",
        holder_agent_id: "known",
        reason: {operation: "deploy"},
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_field_type"}));
    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: "missing-namespace",
        holder_agent_id: "known",
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_resource_id"}));
    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: "path:valid",
        holder_agent_id: "known",
        mode: "shared",
      }),
    ).toThrowError("invalid lease mode: shared");
    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: "path:valid",
        holder_agent_id: "known",
        ttl: "later",
      }),
    ).toThrowError(expect.objectContaining({code: "invalid_lease_ttl"}));
    expect(() =>
      store.acquireLease({
        project_id: "validation",
        resource_id: "path:valid",
        holder_agent_id: "missing",
      }),
    ).toThrowError(expect.objectContaining({code: "agent_not_found"}));
    expect(store.listLeases("validation")).toEqual([]);
    store.close();
  });

  it("uses one clock snapshot for an atomic acquisition", () => {
    const root = makeTemporaryDirectory();
    let dateReads = 0;
    let secondReads = 0;
    const baseDate = new Date("2026-08-06T01:10:00Z");
    const baseSeconds = baseDate.getTime() / 1_000;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => {
        dateReads += 1;
        return new Date(baseDate.getTime() + dateReads * 1_000);
      },
      nowSeconds: () => {
        secondReads += 1;
        return baseSeconds + secondReads;
      },
      requireUserPrefix: false,
    });
    store.registerAgent({project_id: "clock", agent_id: "holder", runtime: "codex"});
    dateReads = 0;
    secondReads = 0;

    const acquired = store.acquireLease({
      project_id: "clock",
      resource_id: "path:clock/snapshot",
      holder_agent_id: "holder",
      ttl: "60s",
    });

    expect(dateReads).toBe(1);
    expect(secondReads).toBe(1);
    expect(acquired).toMatchObject({
      acquired_at: "2026-08-06T01:10:01Z",
      expires_at: baseSeconds + 61,
    });
    store.close();
  });

  it("materializes TTL expiry in complete lease history", () => {
    const root = makeTemporaryDirectory();
    let clock = new Date("2026-08-06T01:20:00Z");
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      now: () => clock,
      requireUserPrefix: false,
    });
    store.registerAgent({project_id: "history", agent_id: "holder", runtime: "codex"});
    const lease = store.acquireLease({
      project_id: "history",
      resource_id: "path:history/report",
      holder_agent_id: "holder",
      ttl: "1s",
    });
    clock = new Date("2026-08-06T01:20:02Z");

    expect(store.listLeases("history")).toEqual([
      expect.objectContaining({lease_id: lease.lease_id, state: "expired"}),
    ]);
    expect(
      store.eventsAfter("history", 0).filter((event) => event.event_type === "lease.expired"),
    ).toHaveLength(1);
    store.close();
  });
});
