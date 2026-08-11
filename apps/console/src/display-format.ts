import type {ActivityEvent, Agent, Task} from "./types";

export function formatClock(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "--:--";
  return new Intl.DateTimeFormat("en", {hour: "2-digit", minute: "2-digit"}).format(date);
}

export function formatDate(value: string): string {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return "Unknown date";
  return new Intl.DateTimeFormat("en", {
    day: "numeric",
    month: "short",
    year: "numeric",
  }).format(date);
}

export function formatRelative(value: string): string {
  const seconds = Math.max(0, Math.floor((Date.now() - new Date(value).getTime()) / 1000));
  if (!Number.isFinite(seconds)) return "unknown";
  if (seconds < 10) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  return `${Math.floor(seconds / 86400)}d ago`;
}

export function sentenceCase(value: string): string {
  const result = value.replace(/[._-]+/g, " ");
  return result.charAt(0).toUpperCase() + result.slice(1);
}

export function presenceName(presence: Agent["presence"]): string {
  return presence === "online" ? "Active" : sentenceCase(presence);
}

export function agentLabel(agent: Agent | null | undefined): string {
  if (!agent) return "Unknown agent";
  return agent.handle ? `@${agent.handle}` : agent.name || agent.agent_id;
}

export function taskTone(status: string): string {
  if (status === "completed") return "success";
  if (["blocked", "needs_human", "failed"].includes(status)) return "danger";
  if (status === "ready_for_review") return "warning";
  if (status === "cancelled") return "muted";
  return "active";
}

export function isActiveTask(task: Task): boolean {
  return !["completed", "cancelled", "failed"].includes(task.status);
}

export function agentWorkState(agent: Agent): string {
  if (agent.current_task) return sentenceCase(agent.current_task.status);
  if (agent.presence === "offline") return "Offline";
  if (agent.status === "busy") return "Busy";
  return agent.presence === "idle" ? "Idle" : "Available";
}

export function eventTone(type: string): string {
  if (type.startsWith("lease.denied") || type.includes("failed")) return "danger";
  if (type.startsWith("lease")) return "warning";
  if (type.startsWith("message")) return "message";
  if (type.startsWith("task")) return "task";
  if (type.startsWith("agent")) return "agent";
  return "neutral";
}

export function eventSummary(event: ActivityEvent): string {
  const payload = event.payload;
  if (event.event_type === "message.sent") {
    return payload.recipient_agent_id
      ? "Sent a direct message"
      : "Published a project broadcast";
  }
  if (event.event_type === "message.acked") return "Acknowledged a message";
  if (event.event_type === "lease.granted") {
    return `Acquired ${String(payload.resource_id || event.resource_id || "a resource")}`;
  }
  if (event.event_type === "lease.released") {
    return `Released ${String(payload.resource_id || event.resource_id || "a resource")}`;
  }
  if (event.event_type === "lease.denied") {
    return `Lease conflict on ${String(payload.resource_id || event.resource_id || "a resource")}`;
  }
  if (event.event_type === "task.created") return `Started ${String(payload.title || "a task")}`;
  if (event.event_type === "task.updated") {
    return `Moved task to ${sentenceCase(String(payload.status || "updated"))}`;
  }
  if (event.event_type === "agent.registered") return "Joined this project";
  if (event.event_type === "agent.status_changed") {
    return `Status changed to ${sentenceCase(String(payload.to || "updated"))}`;
  }
  return sentenceCase(event.event_type);
}
