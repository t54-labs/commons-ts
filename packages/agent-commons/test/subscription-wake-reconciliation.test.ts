import {mkdtempSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {runtimeWakeReconciliationInput} from "../src/daemon/index.js";
import {
  openRuntimeWakeStore,
  type RemoteSubscriptionSnapshot,
} from "../src/storage/index.js";

const directories: string[] = [];

afterEach(async () => {
  const {rm} = await import("node:fs/promises");
  await Promise.all(directories.splice(0).map((directory) => rm(directory, {
    force: true,
    recursive: true,
  })));
});

describe("subscription wake reconciliation", () => {
  it("rejects a malformed complete inbox before it can clear pending attention", () => {
    const home = mkdtempSync(join(tmpdir(), "commons-subscription-wake-"));
    directories.push(home);
    const store = openRuntimeWakeStore({paths: createCommonsPaths({COMMONS_HOME: home})});
    const scope = {remote: "default", project: "platform", subscriber: "reader"};
    try {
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
        message_ids: ["msg_pending"],
        window_complete: true,
      });
      const snapshot = {
        remote: "default",
        project: "platform",
        subscriber: "reader",
        agent_id: "agent_reader",
        event_id: 2,
        reason: "event",
        reconciled_at: "2026-08-08T08:00:00Z",
        state: {
          inbox: {
            messages: [{body: "missing message id"}],
            page: {window_complete: true},
          },
        },
      } as unknown as RemoteSubscriptionSnapshot;
      expect(() => runtimeWakeReconciliationInput(snapshot))
        .toThrowError(expect.objectContaining({code: "runtime_wake_reconciliation_invalid"}));
      expect(store.listNotifications(scope)).toEqual([
        expect.objectContaining({message_id: "msg_pending", state: "pending"}),
      ]);
    } finally {
      store.close();
    }
  });
});
