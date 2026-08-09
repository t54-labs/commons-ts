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

  it("renders untrusted coordination fields without terminal control sequences", () => {
    const rendered = humanize({
      messages: [{
        message_id: "msg_1\u001b]8;;https://example.invalid\u0007",
        sender_agent_id: "agent_1\u001b[31m",
        body: "<b>review</b> **now**\u001b[2J",
      }],
      page: {returned_count: 1, window_complete: true, pages_fetched: 1},
    });

    expect(rendered).toContain("<b>review</b> **now**\\x1b[2J");
    expect(rendered).not.toContain("\u001b");
    expect(rendered).not.toContain("\u0007");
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

  it("renders healthy and degraded durable subscription diagnostics", () => {
    expect(humanize({
      ok: true,
      capable: true,
      ready: true,
      daemon: {
        pid: 4242,
        pid_alive: true,
        http_healthy: true,
        url: "http://127.0.0.1:8765/health",
      },
      subscriptions: {
        enabled: true,
        ready: true,
        readiness_error_code: null,
        configured: 1,
        running: 1,
        reconnecting: 0,
        degraded: 0,
        registry_schema_version: 1,
        registry_supported_schema_version: 1,
        registry_error_code: null,
        workers: [{
          remote: "default",
          project: "commons-team",
          subscriber: "agent_1",
          phase: "running",
          last_event_id: 42,
          last_reconciled_event_id: 42,
          last_error_code: null,
        }],
      },
    })).toBe([
      "Commons subscription supervisor: READY",
      "Daemon: running (pid=4242, health=ok)",
      "Subscriptions: 1 configured, 1 running, 0 reconnecting, 0 degraded",
      "Registry: schema 1/1",
      "  - default/commons-team agent_1: running (event=42, reconciled=42)",
      "",
    ].join("\n"));

    const degraded = humanize({
      ok: false,
      capable: true,
      ready: false,
      error: "commonsd subscriptions are not ready\u001b[31m",
      daemon: {
        pid: 4242,
        pid_alive: true,
        http_healthy: true,
        url: "http://127.0.0.1:8765/health",
      },
      subscriptions: {
        enabled: true,
        ready: false,
        readiness_error_code: "subscription_workers_reconnecting",
        configured: 1,
        running: 0,
        reconnecting: 1,
        degraded: 0,
        registry_schema_version: 1,
        registry_supported_schema_version: 1,
        registry_error_code: null,
        workers: [],
      },
    });
    expect(degraded).toContain("Commons subscription supervisor: NOT READY\n");
    expect(degraded).toContain("Reason: subscription_workers_reconnecting\n");
    expect(degraded).not.toContain("\u001b");

    expect(humanize({
      ok: false,
      daemon: {
        pid: null,
        pid_alive: false,
        http_healthy: false,
        url: "http://127.0.0.1:8765/health",
      },
      error: "commonsd is not healthy",
    })).toBe([
      "Commons subscription supervisor: NOT READY",
      "Daemon: stopped (pid=None, health=failed)",
      "Reason: commonsd is not healthy",
      "",
    ].join("\n"));
  });

  it("renders daemon logs without allowing terminal control sequences", () => {
    const rendered = humanize({
      ok: true,
      path: "/tmp/commonsd.log\u0007",
      lines: ["ready", "bad\u001b[31mline"],
    });

    expect(rendered).toBe([
      "Commons daemon log: /tmp/commonsd.log\\x07",
      "  ready",
      "  bad\\x1b[31mline",
      "",
    ].join("\n"));
    expect(rendered).not.toContain("\u001b");
    expect(rendered).not.toContain("\u0007");
  });
});
