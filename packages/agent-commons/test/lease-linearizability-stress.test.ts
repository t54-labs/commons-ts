import {fork, type ChildProcess} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, type CommonsPaths} from "../src/config/index.js";
import {openRelayStore} from "../src/storage/index.js";

const workerPath = fileURLToPath(
  new URL("fixtures/relay-lease-stress-worker.mjs", import.meta.url),
);
const storageModuleUrl = new URL("../dist/storage/index.js", import.meta.url).href;
const configModuleUrl = new URL("../dist/config/index.js", import.meta.url).href;
const temporaryDirectories: string[] = [];
const liveWorkers = new Set<LeaseStressWorker>();
let commandSequence = 0;

interface LeaseValue {
  canonicalResourceId: string;
  expiresAt: number;
  fencingEpoch: number;
  holderAgentId: string;
  leaseId: string;
  state: string;
}

interface ReleaseValue {
  lease_id: string;
  newly_released: boolean;
  ok: boolean;
  state: string;
}

interface WorkerSuccess<T = LeaseValue | ReleaseValue> {
  type: "result";
  requestId: string;
  operation: LeaseCommand["operation"];
  outcome: "ok";
  value: T;
}

interface WorkerFailure {
  type: "result";
  requestId: string;
  operation: LeaseCommand["operation"];
  outcome: "error";
  code: string;
  message: string;
}

type WorkerResult<T = LeaseValue | ReleaseValue> = WorkerSuccess<T> | WorkerFailure;

type LeaseCommand =
  | {
      operation: "acquire";
      clockSeconds: number;
      resourceId: string;
      mode?: string;
      ttlSeconds: number;
    }
  | {
      operation: "renew";
      clockSeconds: number;
      leaseId: string;
      fencingEpoch: number;
      ttlSeconds: number;
    }
  | {
      operation: "release";
      clockSeconds: number;
      leaseId: string;
      fencingEpoch: number;
    };

interface PendingCommand {
  resolve(value: WorkerResult): void;
  reject(error: Error): void;
  timeout: NodeJS.Timeout;
}

interface LeaseStressWorker {
  agentId: string;
  process: ChildProcess;
  ready: Promise<void>;
  exited: Promise<void>;
  run<T = LeaseValue | ReleaseValue>(command: LeaseCommand): Promise<WorkerResult<T>>;
  stop(): Promise<void>;
}

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-lease-stress-"));
  temporaryDirectories.push(directory);
  return directory;
}

function startWorker(paths: CommonsPaths, projectId: string, agentId: string): LeaseStressWorker {
  const child = fork(
    workerPath,
    [storageModuleUrl, configModuleUrl, paths.home, projectId, agentId],
    {stdio: ["ignore", "ignore", "pipe", "ipc"]},
  );
  const pending = new Map<string, PendingCommand>();
  const stderr: string[] = [];
  child.stderr?.setEncoding("utf8");
  child.stderr?.on("data", (chunk: string) => stderr.push(chunk));

  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  let readyReceived = false;
  let stopping = false;

  child.on("message", (message: unknown) => {
    if (!message || typeof message !== "object") return;
    if ((message as {type?: unknown}).type === "ready") {
      readyReceived = true;
      resolveReady();
      return;
    }
    if ((message as {type?: unknown}).type !== "result") return;
    const result = message as WorkerResult;
    const command = pending.get(result.requestId);
    if (!command) return;
    clearTimeout(command.timeout);
    pending.delete(result.requestId);
    command.resolve(result);
  });

  const exited = new Promise<void>((resolve, reject) => {
    child.once("error", (error) => {
      rejectReady(error);
      for (const command of pending.values()) {
        clearTimeout(command.timeout);
        command.reject(error);
      }
      pending.clear();
      reject(error);
    });
    child.once("exit", (code) => {
      const detail = stderr.join("").trim();
      if (!readyReceived) {
        rejectReady(new Error(`lease stress worker ${agentId} failed before ready: ${detail}`));
      }
      if (!stopping || code !== 0) {
        const error = new Error(
          `lease stress worker ${agentId} exited unexpectedly (${String(code)}): ${detail}`,
        );
        for (const command of pending.values()) {
          clearTimeout(command.timeout);
          command.reject(error);
        }
        pending.clear();
        reject(error);
        return;
      }
      resolve();
    });
  });

  const worker: LeaseStressWorker = {
    agentId,
    process: child,
    ready,
    exited,
    run: <T = LeaseValue | ReleaseValue>(command: LeaseCommand): Promise<WorkerResult<T>> => {
      const requestId = `command_${String(++commandSequence).padStart(8, "0")}`;
      return new Promise<WorkerResult<T>>((resolve, reject) => {
        const timeout = setTimeout(() => {
          pending.delete(requestId);
          reject(new Error(`lease stress command timed out: ${requestId}`));
        }, 10_000);
        pending.set(requestId, {
          resolve: (value) => resolve(value as WorkerResult<T>),
          reject,
          timeout,
        });
        child.send({type: "command", requestId, ...command}, (error) => {
          if (!error) return;
          const queued = pending.get(requestId);
          if (!queued) return;
          clearTimeout(queued.timeout);
          pending.delete(requestId);
          reject(error);
        });
      });
    },
    stop: async () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      stopping = true;
      child.send({type: "stop"});
      await exited;
    },
  };
  liveWorkers.add(worker);
  void ready.catch(() => undefined);
  void exited.catch(() => undefined);
  return worker;
}

async function stopWorkers(workers: readonly LeaseStressWorker[]): Promise<void> {
  await Promise.allSettled(workers.map((worker) => worker.stop()));
  for (const worker of workers) liveWorkers.delete(worker);
}

function initializeProject(
  paths: CommonsPaths,
  projectId: string,
  agentIds: readonly string[],
): void {
  const store = openRelayStore({paths, requireUserPrefix: false});
  try {
    for (const agentId of agentIds) {
      store.registerAgent({project_id: projectId, agent_id: agentId, runtime: "codex"});
    }
  } finally {
    store.close();
  }
}

function aliases(round: number): string[] {
  return [
    `PATH:Linear/./Resource-${round}/`,
    `path:linear//resource-${round}`,
    `Path:LINEAR\\resource-${round}\\`,
    `path:linear/resource-${round}/`,
  ];
}

function requireSuccess<T>(result: WorkerResult<T>): T {
  expect(result.outcome).toBe("ok");
  if (result.outcome !== "ok") throw new Error(`${result.code}: ${result.message}`);
  return result.value;
}

afterEach(async () => {
  for (const worker of liveWorkers) {
    if (worker.process.exitCode === null && worker.process.signalCode === null) {
      worker.process.kill("SIGKILL");
    }
  }
  await Promise.allSettled([...liveWorkers].map((worker) => worker.exited));
  liveWorkers.clear();
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("Relay lease linearizability stress", () => {
  it("serializes canonical-alias acquisition races with one winner per resource", async () => {
    const paths = createCommonsPaths({COMMONS_HOME: join(makeTemporaryDirectory(), "home")});
    const projectId = "alias-stress";
    const agentIds = Array.from({length: 8}, (_, index) => `contender-${index}`);
    initializeProject(paths, projectId, agentIds);
    const workers = agentIds.map((agentId) => startWorker(paths, projectId, agentId));
    await Promise.all(workers.map((worker) => worker.ready));

    try {
      for (let round = 0; round < 24; round += 1) {
        const forms = aliases(round);
        const results = await Promise.all(workers.map((worker, index) => worker.run<LeaseValue>({
          operation: "acquire",
          clockSeconds: 1_786_200_000 + round,
          resourceId: forms[index % forms.length]!,
          ttlSeconds: 3_600,
        })));
        const acquired = results.filter((result) => result.outcome === "ok");
        const denied = results.filter((result) => result.outcome === "error");
        expect(acquired).toHaveLength(1);
        expect(denied).toHaveLength(workers.length - 1);
        expect(denied.every((result) => result.code === "lease_conflict")).toBe(true);
        expect(requireSuccess(acquired[0]!).canonicalResourceId).toBe(
          `path:linear/resource-${round}`,
        );
      }
    } finally {
      await stopWorkers(workers);
    }

    const verificationClock = 1_786_200_024;
    const verification = openRelayStore({
      paths,
      now: () => new Date(verificationClock * 1_000),
      nowSeconds: () => verificationClock,
      requireUserPrefix: false,
    });
    try {
      const active = verification.listLeases(projectId, true);
      expect(active).toHaveLength(24);
      expect(new Set(active.map((lease) => lease.canonical_resource_id)).size).toBe(24);
      expect(active.every((lease) => lease.fencing_epoch === 1)).toBe(true);
      const events = verification.eventsAfter(projectId, 0, 500);
      expect(events.filter((event) => event.event_type === "lease.granted")).toHaveLength(24);
      expect(events.filter((event) => event.event_type === "lease.denied")).toHaveLength(168);
      expect(verification.integrityCheck()).toBe("ok");
    } finally {
      verification.close();
    }
  }, 60_000);

  it("linearizes repeated renew and release races for the exact holder", async () => {
    const paths = createCommonsPaths({COMMONS_HOME: join(makeTemporaryDirectory(), "home")});
    const projectId = "renew-release-stress";
    initializeProject(paths, projectId, ["holder"]);
    const workers = [
      startWorker(paths, projectId, "holder"),
      startWorker(paths, projectId, "holder"),
    ];
    await Promise.all(workers.map((worker) => worker.ready));
    let successfulRenewals = 0;

    try {
      for (let round = 0; round < 64; round += 1) {
        const clockSeconds = 1_786_300_000 + round * 10;
        const lease = requireSuccess(await workers[0]!.run<LeaseValue>({
          operation: "acquire",
          clockSeconds,
          resourceId: `deploy-slot:stress/round-${round}`,
          ttlSeconds: 300,
        }));
        const [renewed, released] = await Promise.all([
          workers[0]!.run<LeaseValue>({
            operation: "renew",
            clockSeconds: clockSeconds + 1,
            leaseId: lease.leaseId,
            fencingEpoch: lease.fencingEpoch,
            ttlSeconds: 600,
          }),
          workers[1]!.run<ReleaseValue>({
            operation: "release",
            clockSeconds: clockSeconds + 1,
            leaseId: lease.leaseId,
            fencingEpoch: lease.fencingEpoch,
          }),
        ]);
        expect(released.outcome).toBe("ok");
        expect(requireSuccess(released)).toMatchObject({
          lease_id: lease.leaseId,
          newly_released: true,
          state: "released",
        });
        if (renewed.outcome === "ok") successfulRenewals += 1;
        else expect(renewed.code).toBe("inactive_lease");
      }
    } finally {
      await stopWorkers(workers);
    }

    const verification = openRelayStore({paths, requireUserPrefix: false});
    try {
      expect(verification.listLeases(projectId, true)).toEqual([]);
      const events = verification.eventsAfter(projectId, 0, 500);
      expect(events.filter((event) => event.event_type === "lease.granted")).toHaveLength(64);
      expect(events.filter((event) => event.event_type === "lease.released")).toHaveLength(64);
      expect(events.filter((event) => event.event_type === "lease.renewed")).toHaveLength(
        successfulRenewals,
      );
      expect(verification.integrityCheck()).toBe("ok");
    } finally {
      verification.close();
    }
  }, 60_000);

  it("hands expired aliases to successors and rejects every stale holder action", async () => {
    const paths = createCommonsPaths({COMMONS_HOME: join(makeTemporaryDirectory(), "home")});
    const projectId = "expiry-stress";
    initializeProject(paths, projectId, ["stale", "successor"]);
    const stale = startWorker(paths, projectId, "stale");
    const successor = startWorker(paths, projectId, "successor");
    const workers = [stale, successor];
    await Promise.all(workers.map((worker) => worker.ready));

    try {
      for (let round = 0; round < 48; round += 1) {
        const clockSeconds = 1_786_400_000 + round * 10;
        const forms = aliases(round + 1000);
        const expired = requireSuccess(await stale.run<LeaseValue>({
          operation: "acquire",
          clockSeconds,
          resourceId: forms[round % forms.length]!,
          ttlSeconds: 1,
        }));
        const current = requireSuccess(await successor.run<LeaseValue>({
          operation: "acquire",
          clockSeconds: clockSeconds + 2,
          resourceId: forms[(round + 1) % forms.length]!,
          ttlSeconds: 300,
        }));
        expect(current.canonicalResourceId).toBe(expired.canonicalResourceId);
        expect(current.fencingEpoch).toBe(expired.fencingEpoch + 1);

        const [staleRenewal, staleRelease] = await Promise.all([
          stale.run<LeaseValue>({
            operation: "renew",
            clockSeconds: clockSeconds + 2,
            leaseId: expired.leaseId,
            fencingEpoch: expired.fencingEpoch,
            ttlSeconds: 300,
          }),
          successor.run<ReleaseValue>({
            operation: "release",
            clockSeconds: clockSeconds + 2,
            leaseId: current.leaseId,
            fencingEpoch: expired.fencingEpoch,
          }),
        ]);
        expect(staleRenewal).toMatchObject({outcome: "error", code: "inactive_lease"});
        expect(staleRelease).toMatchObject({outcome: "error", code: "stale_fencing_epoch"});
        expect(requireSuccess(await successor.run<ReleaseValue>({
          operation: "release",
          clockSeconds: clockSeconds + 3,
          leaseId: current.leaseId,
          fencingEpoch: current.fencingEpoch,
        }))).toMatchObject({newly_released: true, state: "released"});
      }
    } finally {
      await stopWorkers(workers);
    }

    const verification = openRelayStore({paths, requireUserPrefix: false});
    try {
      expect(verification.listLeases(projectId, true)).toEqual([]);
      const events = verification.eventsAfter(projectId, 0, 500);
      expect(events.filter((event) => event.event_type === "lease.expired")).toHaveLength(48);
      expect(events.filter((event) => event.event_type === "lease.granted")).toHaveLength(96);
      expect(events.filter((event) => event.event_type === "lease.released")).toHaveLength(48);
      expect(verification.integrityCheck()).toBe("ok");
    } finally {
      verification.close();
    }
  }, 60_000);
});
