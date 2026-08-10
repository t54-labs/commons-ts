import {describe, expect, it, vi} from "vitest";
import type {RelayClient} from "../src/client/index.js";
import {createRelayGuardedCoordination} from "../src/cli/guarded-coordination.js";

describe("Relay guarded coordination", () => {
  it("reports idle even when the outcome status broadcast fails", async () => {
    const heartbeats: string[] = [];
    const client = {
      acquireLease: vi.fn(async () => ({
        lease_id: "lease_test",
        resource_id: "path:workspace/file.txt",
        mode: "exclusive",
        holder_agent_id: "agent_test",
        fencing_epoch: 7,
        expires_at: Date.now() / 1_000 + 60,
      })),
      heartbeatAgent: vi.fn(async (_agent: string, status: string) => {
        heartbeats.push(status);
        return {};
      }),
      sendMessage: vi.fn(async () => {
        throw new Error("status endpoint unavailable");
      }),
      close: vi.fn(async () => undefined),
    } as unknown as RelayClient;
    const monitorClient = {
      close: vi.fn(async () => undefined),
    } as unknown as RelayClient;
    const session = createRelayGuardedCoordination(client, monitorClient, "project");

    const lease = await session.acquireLease({
      resourceId: "path:workspace/file.txt",
      mode: "exclusive",
      ttl: "1m",
      reason: "test cleanup",
      holderAgentId: "agent_test",
    });
    await session.startOperation({
      leaseId: lease.lease_id,
      resourceId: lease.resource_id,
      mode: lease.mode,
      ttl: "1m",
      reason: "test cleanup",
      holderAgentId: lease.holder_agent_id,
      command: [],
    });

    await expect(
      session.finishOperation(null, {
        state: "completed",
        exitCode: 0,
        actorAgentId: "agent_test",
      }),
    ).resolves.toBeUndefined();
    expect(heartbeats).toEqual(["busy", "idle"]);
    await session.close();
    expect(heartbeats).toEqual(["busy", "idle"]);
  });
});
