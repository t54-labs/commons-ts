const [storageModuleUrl, configModuleUrl, home, projectId, agentId] = process.argv.slice(2);

if (!storageModuleUrl || !configModuleUrl || !home || !projectId || !agentId || !process.send) {
  throw new Error("lease stress worker requires module URLs, home, project, agent, and IPC");
}

const [{openRelayStore}, {createCommonsPaths}] = await Promise.all([
  import(storageModuleUrl),
  import(configModuleUrl),
]);

let clockSeconds = Date.now() / 1_000;
const store = openRelayStore({
  paths: createCommonsPaths({COMMONS_HOME: home}),
  now: () => new Date(clockSeconds * 1_000),
  nowSeconds: () => clockSeconds,
  requireUserPrefix: false,
});
function leaseValue(lease) {
  return {
    canonicalResourceId: lease.canonical_resource_id,
    expiresAt: lease.expires_at,
    fencingEpoch: lease.fencing_epoch,
    holderAgentId: lease.holder_agent_id,
    leaseId: lease.lease_id,
    state: lease.state,
  };
}

process.send({type: "ready", agentId});
process.on("message", (message) => {
  if (!message || typeof message !== "object") return;
  if (message.type === "stop") {
    store.close();
    process.disconnect();
    return;
  }
  if (message.type !== "command" || typeof message.requestId !== "string") return;

  clockSeconds = message.clockSeconds;
  try {
    let value;
    if (message.operation === "acquire") {
      value = leaseValue(store.acquireLease({
        project_id: projectId,
        resource_id: message.resourceId,
        holder_agent_id: agentId,
        mode: message.mode ?? "exclusive",
        ttl_seconds: message.ttlSeconds,
      }));
    } else if (message.operation === "renew") {
      value = leaseValue(store.renewLease(message.leaseId, {
        project_id: projectId,
        holder_agent_id: agentId,
        fencing_epoch: message.fencingEpoch,
        ttl_seconds: message.ttlSeconds,
      }));
    } else if (message.operation === "release") {
      value = store.releaseLease(
        message.leaseId,
        agentId,
        projectId,
        message.fencingEpoch,
      );
    } else {
      throw new Error(`unsupported operation: ${String(message.operation)}`);
    }
    process.send?.({
      type: "result",
      requestId: message.requestId,
      operation: message.operation,
      outcome: "ok",
      value,
    });
  } catch (error) {
    process.send?.({
      type: "result",
      requestId: message.requestId,
      operation: message.operation,
      outcome: "error",
      code: typeof error?.code === "string" ? error.code : "unexpected_error",
      message: error instanceof Error ? error.message : String(error),
    });
  }
});
