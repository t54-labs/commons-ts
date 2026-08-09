import {prettyJson} from "../core/index.js";

type OutputRecord = Record<string, unknown>;

function record(value: unknown): OutputRecord {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as OutputRecord
    : {};
}

function records(value: unknown): OutputRecord[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function pythonString(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  return String(value);
}

function terminalSafe(value: unknown): string {
  return pythonString(value).replace(/[\u0000-\u001f\u007f-\u009f]/gu, (character) =>
    `\\x${(character.codePointAt(0) ?? 0).toString(16).padStart(2, "0")}`,
  );
}

function humanInbox(value: OutputRecord): string {
  const messages = records(value["messages"]);
  const page = record(value["page"]);
  const lines = [
    `Inbox: ${pythonString(page["returned_count"] ?? messages.length)} messages ` +
      `(complete=${pythonString(page["window_complete"])}, ` +
      `pages=${pythonString(page["pages_fetched"] ?? 1)})`,
  ];
  for (const message of messages) {
    lines.push(
      `  - ${terminalSafe(message["message_id"])} from ` +
        `${terminalSafe(message["sender_agent_id"] || "unknown")}: ` +
        `${terminalSafe(message["body"]).slice(0, 100)}`,
    );
  }
  if (page["next_cursor"]) lines.push(`Next cursor: ${terminalSafe(page["next_cursor"])}`);
  return `${lines.join("\n")}\n`;
}

function humanStatus(value: OutputRecord): string {
  const agents = records(value["agents"]);
  const leases = records(value["active_leases"]);
  const messages = records(value["unread_messages"]);
  const tasks = records(value["tasks"]);
  const lines = ["Commons status", "", `Agents: ${agents.length}`];
  for (const agent of agents.slice(0, 8)) {
    lines.push(
      `  - ${terminalSafe(agent["name"] || agent["agent_id"])} ` +
        `[${terminalSafe(agent["runtime"])}] ${terminalSafe(agent["status"])} ` +
        `${terminalSafe(agent["workspace"] || "")}`,
    );
  }
  lines.push("", `Active leases: ${leases.length}`);
  for (const lease of leases.slice(0, 8)) {
    lines.push(
      `  - ${terminalSafe(lease["resource_id"])} ${terminalSafe(lease["mode"])} by ` +
        `${terminalSafe(lease["holder_agent_id"] || "unknown")} ` +
        `(lease=${terminalSafe(lease["lease_id"])}, ` +
        `epoch=${terminalSafe(lease["fencing_epoch"])})`,
    );
  }
  lines.push("", `Unread messages: ${messages.length}`);
  for (const message of messages.slice(0, 8)) {
    lines.push(
      `  - ${terminalSafe(message["message_id"])} from ` +
        `${terminalSafe(message["sender_agent_id"])}: ` +
        `${terminalSafe(message["body"]).slice(0, 100)}`,
    );
  }
  lines.push("", `Recent tasks: ${tasks.length}`);
  for (const task of tasks.slice(0, 8)) {
    lines.push(
      `  - ${terminalSafe(task["task_id"])} [${terminalSafe(task["status"])}] ` +
        `${terminalSafe(task["title"])}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function humanConflicts(value: OutputRecord): string {
  const conflicts = records(value["conflicts"]);
  const resource = terminalSafe(value["resource_id"]);
  const mode = terminalSafe(value["mode"]);
  if (conflicts.length === 0) return `No conflicts for ${resource} (${mode})\n`;
  const lines = [`Conflicts for ${resource} (${mode}):`];
  for (const conflict of conflicts) {
    lines.push(
      `  - held by ${terminalSafe(conflict["holder_agent_id"] || "unknown")} as ` +
        `${terminalSafe(conflict["mode"])} (lease=${terminalSafe(conflict["lease_id"])}, ` +
        `epoch=${terminalSafe(conflict["fencing_epoch"])})`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function humanDaemonLogs(value: OutputRecord): string {
  const lines = Array.isArray(value["lines"]) ? value["lines"] : [];
  const rendered = [`Commons daemon log: ${terminalSafe(value["path"])}`];
  if (lines.length === 0) rendered.push("  (no log entries)");
  else rendered.push(...lines.map((line) => `  ${terminalSafe(line)}`));
  return `${rendered.join("\n")}\n`;
}

function humanSubscriptionStatus(value: OutputRecord): string {
  const daemon = record(value["daemon"]);
  const subscriptions = record(value["subscriptions"]);
  const workers = records(subscriptions["workers"]);
  const ready = value["ready"] === true && subscriptions["ready"] === true;
  const pidAlive = daemon["pid_alive"] === true;
  const httpHealthy = daemon["http_healthy"] === true;
  const daemonState = pidAlive && httpHealthy ? "running" : pidAlive ? "unhealthy" : "stopped";
  const lines = [
    `Commons subscription supervisor: ${ready ? "READY" : "NOT READY"}`,
    `Daemon: ${daemonState} (pid=${terminalSafe(daemon["pid"])}, health=${httpHealthy ? "ok" : "failed"})`,
  ];
  if (Object.keys(subscriptions).length > 0) {
    lines.push(
      `Subscriptions: ${terminalSafe(subscriptions["configured"])} configured, ` +
        `${terminalSafe(subscriptions["running"])} running, ` +
        `${terminalSafe(subscriptions["reconnecting"])} reconnecting, ` +
        `${terminalSafe(subscriptions["degraded"])} degraded`,
      `Registry: schema ${terminalSafe(subscriptions["registry_schema_version"])}/` +
        `${terminalSafe(subscriptions["registry_supported_schema_version"])}`,
    );
    for (const worker of workers) {
      const error = worker["last_error_code"];
      lines.push(
        `  - ${terminalSafe(worker["remote"])}/${terminalSafe(worker["project"])} ` +
          `${terminalSafe(worker["subscriber"])}: ${terminalSafe(worker["phase"])} ` +
          `(event=${terminalSafe(worker["last_event_id"])}, ` +
          `reconciled=${terminalSafe(worker["last_reconciled_event_id"])}${
            error === null || error === undefined ? "" : `, error=${terminalSafe(error)}`
          })`,
      );
    }
  }
  if (!ready) {
    const reason =
      subscriptions["readiness_error_code"] ??
      subscriptions["registry_error_code"] ??
      value["error"] ??
      "subscription_status_unavailable";
    lines.push(`Reason: ${terminalSafe(reason)}`);
  }
  return `${lines.join("\n")}\n`;
}

export function serializeJson(value: unknown): string {
  return `${prettyJson(value)}\n`;
}

export function humanize(value: unknown): string {
  if (typeof value === "string") return `${value}\n`;
  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const object = value as OutputRecord;
    if ("messages" in object && "page" in object) return humanInbox(object);
    if (
      ["agents", "tasks", "active_leases", "unread_messages"].every((key) => key in object)
    ) {
      return humanStatus(object);
    }
    if ("conflicts" in object) return humanConflicts(object);
    if ("path" in object && Array.isArray(object["lines"])) return humanDaemonLogs(object);
    if (
      "daemon" in object &&
      ("subscriptions" in object || "capable" in object || "error" in object)
    ) {
      return humanSubscriptionStatus(object);
    }
    if (object["ok"] === true) return "ok\n";
  }
  return serializeJson(value);
}
