import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it, vi} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {startRuntimeWakeSupervisor} from "../src/daemon/index.js";
import type {
  DeliverPendingRuntimeWakeOptions,
  RuntimeWakeDeliveryResult,
} from "../src/runtime-adapters/index.js";
import {openRuntimeWakeStore} from "../src/storage/index.js";

const directories: string[] = [];
const scope = {remote: "default", project: "platform", subscriber: "reader"} as const;

function temporaryHome(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-runtime-wake-supervisor-"));
  directories.push(directory);
  return directory;
}

async function waitFor(
  description: string,
  predicate: () => boolean | Promise<boolean>,
  timeoutMs = 3_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 10));
  }
  throw new Error(`timed out waiting for ${description}`);
}

function idleResult(
  outcome: RuntimeWakeDeliveryResult["outcome"] = "idle",
): RuntimeWakeDeliveryResult {
  return {
    outcome,
    claim_id: null,
    target_generation: 1,
    notification_count: 0,
    error_code: null,
    cleanup_error_code: null,
    worker: null,
  };
}

afterEach(() => {
  for (const directory of directories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("runtime wake supervisor", () => {
  it("leaves default next-turn attention for the lifecycle hook", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeWakeStore({paths});
    store.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      workspace: "/workspace/project",
    });
    store.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_1"],
      window_complete: true,
    });
    store.close();
    const deliver = vi.fn(async () => idleResult());
    const supervisor = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      deliver,
    });
    try {
      await supervisor.refresh();
      expect(supervisor.status()).toMatchObject({
        ready: true,
        configured: 1,
        automatic: 0,
        waiting_next_turn: 1,
        workers: [{phase: "waiting_next_turn", pending: 1}],
      });
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      await supervisor.close();
    }
  });

  it("blocks automatic delivery during activation and drains it after completion", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeWakeStore({paths});
    store.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "new_run",
      executable: "/opt/codex",
      workspace: "/workspace/project",
    });
    store.beginActivation({...scope, agent_id: "agent_reader"});
    store.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_1"],
      window_complete: true,
    });
    store.close();
    const deliver = vi.fn(async (
      options: DeliverPendingRuntimeWakeOptions,
    ): Promise<RuntimeWakeDeliveryResult> => {
      const claim = options.store.claimPending(options.scope);
      if (claim === null) return idleResult();
      options.store.completeClaim(options.scope, claim.claim_id, claim.target_generation);
      return {
        ...idleResult("delivered"),
        claim_id: claim.claim_id,
        target_generation: claim.target_generation,
        notification_count: claim.notifications.length,
      };
    });
    const supervisor = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      deliver,
    });
    try {
      await supervisor.refresh();
      expect(supervisor.status()).toMatchObject({
        ready: false,
        activating: 1,
        workers: [{phase: "activating", activation_pending: true, pending: 1}],
      });
      expect(deliver).not.toHaveBeenCalled();

      const activation = openRuntimeWakeStore({paths});
      activation.completeActivation({...scope, agent_id: "agent_reader"});
      activation.close();
      supervisor.notify(scope);
      await waitFor("automatic delivery", () =>
        supervisor.status().workers[0]?.deliveries === 1,
      );
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(supervisor.status()).toMatchObject({
        ready: true,
        activating: 0,
        automatic: 1,
        running: 0,
        workers: [{phase: "idle", pending: 0, last_outcome: "delivered"}],
      });
    } finally {
      await supervisor.close();
    }
  });

  it("aborts an in-flight delivery when the target generation changes", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeWakeStore({paths});
    store.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "new_run",
      executable: "/opt/codex",
      workspace: "/workspace/project",
    });
    store.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_1"],
      window_complete: true,
    });
    store.close();
    let observedAbort = false;
    const started = Promise.withResolvers<void>();
    const deliver = vi.fn((options: DeliverPendingRuntimeWakeOptions) => {
      started.resolve();
      return new Promise<RuntimeWakeDeliveryResult>((resolvePromise) => {
        options.signal?.addEventListener("abort", () => {
          observedAbort = true;
          resolvePromise(idleResult("cleared"));
        }, {once: true});
      });
    });
    const supervisor = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      deliver,
    });
    try {
      await started.promise;
      const competing = openRuntimeWakeStore({paths});
      const target = competing.getTarget(scope)!;
      competing.upsertTarget({...target, enabled: false});
      competing.close();
      supervisor.notify(scope);
      await waitFor("delivery cancellation", () => observedAbort);
      expect(supervisor.status().running).toBe(0);
    } finally {
      await supervisor.close();
    }
  });

  it("does not carry retry backoff into a corrected target generation", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeWakeStore({paths});
    store.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "new_run",
      executable: "/opt/broken-codex",
      workspace: "/workspace/project",
    });
    store.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_1"],
      window_complete: true,
    });
    store.close();
    const deliver = vi.fn(async (): Promise<RuntimeWakeDeliveryResult> =>
      idleResult("retry_scheduled"));
    const supervisor = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      deliver,
    });
    try {
      await waitFor("first failed generation", () => deliver.mock.calls.length === 1);
      await waitFor("retrying status", () =>
        supervisor.status().workers[0]?.phase === "retrying");

      const corrected = openRuntimeWakeStore({paths});
      const target = corrected.getTarget(scope)!;
      corrected.upsertTarget({...target, executable: "/opt/codex"});
      corrected.close();
      supervisor.notify(scope);

      await waitFor("corrected generation delivery", () => deliver.mock.calls.length === 2);
      expect(supervisor.status().workers[0]).toMatchObject({
        target_generation: 2,
        last_error_code: null,
      });
    } finally {
      await supervisor.close();
    }
  });

  it("enforces the global delivery limit and joins aborted work during close", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeWakeStore({paths});
    for (const index of [1, 2, 3]) {
      const targetScope = {...scope, subscriber: `reader_${String(index)}`};
      store.upsertTarget({
        ...targetScope,
        agent_id: `agent_reader_${String(index)}`,
        runtime: "codex",
        mode: "new_run",
        executable: "/opt/codex",
        workspace: "/workspace/project",
      });
      store.reconcileUnreadMessages({
        ...targetScope,
        agent_id: `agent_reader_${String(index)}`,
        event_id: 1,
        message_ids: [`msg_${String(index)}`],
        window_complete: true,
      });
    }
    store.close();
    let active = 0;
    let maximumActive = 0;
    let aborted = 0;
    const release = Promise.withResolvers<void>();
    const deliver = vi.fn((options: DeliverPendingRuntimeWakeOptions) =>
      new Promise<RuntimeWakeDeliveryResult>((resolvePromise) => {
        active += 1;
        maximumActive = Math.max(maximumActive, active);
        options.signal?.addEventListener("abort", () => {
          aborted += 1;
          void release.promise.then(() => {
            active -= 1;
            resolvePromise(idleResult("cleared"));
          });
        }, {once: true});
      }));
    const supervisor = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      concurrency: 2,
      deliver,
    });
    await waitFor("bounded concurrent deliveries", () => deliver.mock.calls.length === 2);
    expect(supervisor.status().running).toBe(2);
    expect(maximumActive).toBe(2);

    let closed = false;
    const closing = supervisor.close().then(() => {
      closed = true;
    });
    await waitFor("both delivery aborts", () => aborted === 2);
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 25));
    expect(closed).toBe(false);
    expect(deliver).toHaveBeenCalledTimes(2);
    release.resolve();
    await closing;
    expect(closed).toBe(true);
    expect(active).toBe(0);
  });

  it("reclaims claimed-only work left by a dead daemon owner", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const orphan = openRuntimeWakeStore({
      paths,
      processId: 2_147_483_000,
      ownerProcessToken: "dead_owner",
      processIdentityToken: () => null,
      processExists: () => false,
      makeClaimId: () => "orphan_claim",
    });
    orphan.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "new_run",
      executable: "/opt/codex",
      workspace: "/workspace/project",
    });
    orphan.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_orphan"],
      window_complete: true,
    });
    expect(orphan.claimPending({...scope, claim_ttl_seconds: 3_600})).toMatchObject({
      claim_id: "orphan_claim",
    });
    orphan.close();
    const deliver = vi.fn(async (
      options: DeliverPendingRuntimeWakeOptions,
    ): Promise<RuntimeWakeDeliveryResult> => {
      const claim = options.store.claimPending(options.scope);
      if (claim === null) return idleResult();
      options.store.completeClaim(options.scope, claim.claim_id, claim.target_generation);
      return {
        ...idleResult("delivered"),
        claim_id: claim.claim_id,
        target_generation: claim.target_generation,
        notification_count: claim.notifications.length,
      };
    });
    const supervisor = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      deliver,
    });
    try {
      await waitFor("claimed-only crash recovery", () =>
        supervisor.status().workers[0]?.deliveries === 1);
      expect(deliver).toHaveBeenCalledTimes(1);
      expect(supervisor.status()).toMatchObject({
        ready: true,
        workers: [{pending: 0, claimed: 0, last_outcome: "delivered"}],
      });
    } finally {
      await supervisor.close();
    }
  });

  it("keeps one durable claim owner across competing supervisors", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeWakeStore({paths});
    store.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "new_run",
      executable: "/opt/codex",
      workspace: "/workspace/project",
    });
    store.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: Array.from({length: 101}, (_, index) => `msg_${String(index + 1)}`),
      window_complete: true,
    });
    store.close();
    const releaseFirst = Promise.withResolvers<void>();
    let active = 0;
    let maximumActive = 0;
    let successfulClaims = 0;
    const deliver = vi.fn(async (
      options: DeliverPendingRuntimeWakeOptions,
    ): Promise<RuntimeWakeDeliveryResult> => {
      const claim = options.store.claimPending(options.scope);
      if (claim === null) return idleResult();
      successfulClaims += 1;
      active += 1;
      maximumActive = Math.max(maximumActive, active);
      if (successfulClaims === 1) await releaseFirst.promise;
      options.store.completeClaim(options.scope, claim.claim_id, claim.target_generation);
      active -= 1;
      return {
        ...idleResult("delivered"),
        claim_id: claim.claim_id,
        target_generation: claim.target_generation,
        notification_count: claim.notifications.length,
      };
    });
    const first = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      concurrency: 1,
      deliver,
    });
    const second = await startRuntimeWakeSupervisor({
      paths,
      pollIntervalMs: 20,
      concurrency: 1,
      deliver,
    });
    try {
      await waitFor("first durable scope owner", () => successfulClaims === 1);
      await new Promise((resolvePromise) => setTimeout(resolvePromise, 75));
      expect(successfulClaims).toBe(1);
      expect(maximumActive).toBe(1);
      releaseFirst.resolve();
      await waitFor("second serialized batch", () => successfulClaims === 2);
      await waitFor("all serialized notifications", () => {
        const inspection = openRuntimeWakeStore({paths});
        try {
          return inspection.listNotifications(scope, ["delivered"]).length === 101;
        } finally {
          inspection.close();
        }
      });
      expect(maximumActive).toBe(1);
    } finally {
      releaseFirst.resolve();
      await Promise.all([first.close(), second.close()]);
    }
  });

  it("fails closed on stale activation and recovers only a committed registry target", async () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    let current = new Date("2026-08-08T06:00:00Z");
    const store = openRuntimeWakeStore({paths, now: () => current});
    store.beginActivation({...scope, agent_id: "agent_reader"});
    store.upsertTarget({
      ...scope,
      agent_id: "agent_reader",
      runtime: "codex",
      mode: "new_run",
      executable: "/opt/codex",
      workspace: "/workspace/project",
    });
    store.reconcileUnreadMessages({
      ...scope,
      agent_id: "agent_reader",
      event_id: 1,
      message_ids: ["msg_1"],
      window_complete: true,
    });
    store.close();
    current = new Date("2026-08-08T06:01:00Z");
    const deliver = vi.fn(async () => idleResult());
    const stalled = await startRuntimeWakeSupervisor({
      paths,
      now: () => current,
      pollIntervalMs: 20,
      activationRecoverySeconds: 30,
      getSubscriptionTarget: () => null,
      deliver,
    });
    try {
      expect(stalled.status()).toMatchObject({
        ready: false,
        readiness_error_code: "runtime_wake_activation_stalled",
        activating: 0,
        stale_activations: 1,
        degraded: 1,
        workers: [{phase: "failed", activation_pending: true}],
      });
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      await stalled.close();
    }

    const recoveringDeliver = vi.fn(async (
      options: DeliverPendingRuntimeWakeOptions,
    ): Promise<RuntimeWakeDeliveryResult> => {
      const claim = options.store.claimPending(options.scope);
      if (claim === null) return idleResult();
      options.store.completeClaim(options.scope, claim.claim_id, claim.target_generation);
      return {
        ...idleResult("delivered"),
        claim_id: claim.claim_id,
        target_generation: claim.target_generation,
        notification_count: claim.notifications.length,
      };
    });
    const recovered = await startRuntimeWakeSupervisor({
      paths,
      now: () => current,
      pollIntervalMs: 20,
      activationRecoverySeconds: 30,
      getSubscriptionTarget: () => ({
        ...scope,
        agent_id: "agent_reader",
        enabled: true,
        updated_at: "2026-08-08T06:00:02Z",
      }),
      deliver: recoveringDeliver,
    });
    try {
      await waitFor("committed activation recovery", () =>
        recovered.status().workers[0]?.deliveries === 1);
      expect(recovered.status()).toMatchObject({
        ready: true,
        activating: 0,
        stale_activations: 0,
        degraded: 0,
      });
      const inspection = openRuntimeWakeStore({paths, now: () => current});
      try {
        expect(inspection.getActivation(scope)).toBeNull();
      } finally {
        inspection.close();
      }
    } finally {
      await recovered.close();
    }
  });
});
