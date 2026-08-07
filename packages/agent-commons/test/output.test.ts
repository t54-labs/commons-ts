import {describe, expect, it} from "vitest";
import {humanize} from "../src/cli/output.js";

describe("Python-compatible human output", () => {
  it("renders status summaries", () => {
    expect(humanize({
      agents: [{
        agent_id: "agent_1",
        name: "Sergio-api",
        runtime: "codex",
        status: "busy",
        workspace: "/work/api",
      }],
      tasks: [{task_id: "task_1", status: "claimed", title: "Build API"}],
      active_leases: [{
        resource_id: "path:api",
        mode: "write",
        holder_agent_id: "agent_1",
        lease_id: "lease_1",
        fencing_epoch: 3,
      }],
      unread_messages: [{message_id: "msg_1", sender_agent_id: null, body: "Review ready"}],
    })).toBe([
      "Commons status",
      "",
      "Agents: 1",
      "  - Sergio-api [codex] busy /work/api",
      "",
      "Active leases: 1",
      "  - path:api write by agent_1 (lease=lease_1, epoch=3)",
      "",
      "Unread messages: 1",
      "  - msg_1 from None: Review ready",
      "",
      "Recent tasks: 1",
      "  - task_1 [claimed] Build API",
      "",
    ].join("\n"));
  });

  it("renders paginated inbox envelopes", () => {
    expect(humanize({
      messages: [{message_id: "msg_1", sender_agent_id: null, body: "Hello"}],
      page: {
        returned_count: 1,
        window_complete: false,
        pages_fetched: 2,
        next_cursor: "cursor_2",
      },
    })).toBe([
      "Inbox: 1 messages (complete=False, pages=2)",
      "  - msg_1 from unknown: Hello",
      "Next cursor: cursor_2",
      "",
    ].join("\n"));
  });

  it("renders conflict results", () => {
    expect(humanize({
      resource_id: "path:api",
      mode: "write",
      conflicts: [{
        holder_agent_id: null,
        mode: "exclusive",
        lease_id: "lease_1",
        fencing_epoch: 7,
      }],
    })).toBe([
      "Conflicts for path:api (write):",
      "  - held by unknown as exclusive (lease=lease_1, epoch=7)",
      "",
    ].join("\n"));
    expect(humanize({resource_id: "path:api", mode: "write", conflicts: []})).toBe(
      "No conflicts for path:api (write)\n",
    );
  });
});
