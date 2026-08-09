import {createCommonsPaths} from "../config/index.js";
import {openRelayStore} from "../storage/index.js";

function requiredEnvironment(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`${name} is required`);
  return value;
}

function integerEnvironment(name: string): number {
  const value = Number(requiredEnvironment(name));
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${name} must be a non-negative integer`);
  return value;
}

const databasePath = requiredEnvironment("COMMONS_SOAK_DATABASE");
const home = requiredEnvironment("COMMONS_SOAK_HOME");
const project = requiredEnvironment("COMMONS_SOAK_PROJECT");
const recipient = requiredEnvironment("COMMONS_SOAK_RECIPIENT");
const worker = integerEnvironment("COMMONS_SOAK_WORKER");
const iterations = integerEnvironment("COMMONS_SOAK_ITERATIONS");
let sequence = worker * 1_000_000;
const agentId = `agent_${String(10_000 + worker).padStart(16, "0")}`;
const store = openRelayStore({
  paths: createCommonsPaths({COMMONS_HOME: home}),
  databasePath,
  requireUserPrefix: false,
  makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
});

try {
  store.registerAgent({
    project_id: project,
    agent_id: agentId,
    runtime: worker % 2 === 0 ? "codex" : "claude-code",
    handle: `soak-contention-${String(worker)}`,
    host: `soak-worker-${String(worker)}`,
  });
  const bodies: string[] = [];
  let leaseOperations = 0;
  let taskOperations = 0;
  for (let index = 0; index < iterations; index += 1) {
    const body = `soak-contention-${String(worker)}-${String(index).padStart(2, "0")}`;
    store.sendMessage({
      project_id: project,
      sender_agent_id: agentId,
      recipient,
      message_type: "status",
      body,
    });
    bodies.push(body);
    if (index % 5 === 0) {
      const task = store.createTask({
        project_id: project,
        title: `Soak contention task ${String(worker)}-${String(index)}`,
        owner_agent_id: agentId,
        status: "in_progress",
      });
      store.updateTask(task.task_id, {
        project_id: project,
        status: "completed",
        expected_version: task.version,
      });
      taskOperations += 2;
    }
    if (index % 4 === 0) {
      const lease = store.acquireLease({
        project_id: project,
        resource_id: `path:soak/contention/${String(worker)}/${String(index)}`,
        holder_agent_id: agentId,
        mode: "exclusive",
        ttl: "10m",
        reason: "M10.8 contention",
      });
      store.renewLease(lease.lease_id, {
        project_id: project,
        holder_agent_id: agentId,
        fencing_epoch: lease.fencing_epoch,
        ttl: "20m",
      });
      store.releaseLease(lease.lease_id, agentId, project, lease.fencing_epoch);
      leaseOperations += 3;
    }
  }
  process.stdout.write(`${JSON.stringify({
    ok: true,
    worker,
    agent_id: agentId,
    messages: bodies.length,
    bodies,
    task_operations: taskOperations,
    lease_operations: leaseOperations,
  })}\n`);
} catch (error: unknown) {
  process.stderr.write(`${error instanceof Error ? error.stack ?? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  store.close();
}
