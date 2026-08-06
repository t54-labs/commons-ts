const [storageModuleUrl, configModuleUrl, home, projectId, agentId] = process.argv.slice(2);

if (!storageModuleUrl || !configModuleUrl || !home || !projectId || !agentId || !process.send) {
  throw new Error("lease race worker requires module URLs, home, project, agent, and IPC");
}

const [{openRelayStore}, {createCommonsPaths}] = await Promise.all([
  import(storageModuleUrl),
  import(configModuleUrl),
]);
const store = openRelayStore({
  paths: createCommonsPaths({COMMONS_HOME: home}),
  requireUserPrefix: false,
});

process.send({type: "ready", agentId});
process.once("message", (message) => {
  if (!message || message.type !== "start") return;
  try {
    const lease = store.acquireLease({
      project_id: projectId,
      resource_id: "deploy-slot:api/staging",
      holder_agent_id: agentId,
      mode: "exclusive",
      ttl: "30m",
    });
    process.send?.({
      type: "result",
      outcome: "acquired",
      agentId,
      leaseId: lease.lease_id,
      fencingEpoch: lease.fencing_epoch,
    });
  } catch (error) {
    if (error?.code !== "lease_conflict") throw error;
    process.send?.({type: "result", outcome: "denied", agentId, code: error.code});
  } finally {
    store.close();
    process.disconnect();
  }
});
