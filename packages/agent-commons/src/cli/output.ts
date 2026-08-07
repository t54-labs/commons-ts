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
      `  - ${pythonString(message["message_id"])} from ` +
        `${pythonString(message["sender_agent_id"] || "unknown")}: ` +
        `${pythonString(message["body"]).slice(0, 100)}`,
    );
  }
  if (page["next_cursor"]) lines.push(`Next cursor: ${pythonString(page["next_cursor"])}`);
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
      `  - ${pythonString(agent["name"] || agent["agent_id"])} ` +
        `[${pythonString(agent["runtime"])}] ${pythonString(agent["status"])} ` +
        `${pythonString(agent["workspace"] || "")}`,
    );
  }
  lines.push("", `Active leases: ${leases.length}`);
  for (const lease of leases.slice(0, 8)) {
    lines.push(
      `  - ${pythonString(lease["resource_id"])} ${pythonString(lease["mode"])} by ` +
        `${pythonString(lease["holder_agent_id"] || "unknown")} ` +
        `(lease=${pythonString(lease["lease_id"])}, ` +
        `epoch=${pythonString(lease["fencing_epoch"])})`,
    );
  }
  lines.push("", `Unread messages: ${messages.length}`);
  for (const message of messages.slice(0, 8)) {
    lines.push(
      `  - ${pythonString(message["message_id"])} from ` +
        `${pythonString(message["sender_agent_id"])}: ` +
        `${pythonString(message["body"]).slice(0, 100)}`,
    );
  }
  lines.push("", `Recent tasks: ${tasks.length}`);
  for (const task of tasks.slice(0, 8)) {
    lines.push(
      `  - ${pythonString(task["task_id"])} [${pythonString(task["status"])}] ` +
        `${pythonString(task["title"])}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

function humanConflicts(value: OutputRecord): string {
  const conflicts = records(value["conflicts"]);
  const resource = pythonString(value["resource_id"]);
  const mode = pythonString(value["mode"]);
  if (conflicts.length === 0) return `No conflicts for ${resource} (${mode})\n`;
  const lines = [`Conflicts for ${resource} (${mode}):`];
  for (const conflict of conflicts) {
    lines.push(
      `  - held by ${pythonString(conflict["holder_agent_id"] || "unknown")} as ` +
        `${pythonString(conflict["mode"])} (lease=${pythonString(conflict["lease_id"])}, ` +
        `epoch=${pythonString(conflict["fencing_epoch"])})`,
    );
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
    if (object["ok"] === true) return "ok\n";
  }
  return serializeJson(value);
}
