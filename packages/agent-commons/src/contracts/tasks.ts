export const RELAY_TASK_STATUSES = [
  "created",
  "claimed",
  "in_progress",
  "blocked",
  "needs_human",
  "ready_for_review",
  "completed",
  "cancelled",
  "failed",
] as const;

export type RelayTaskStatus = (typeof RELAY_TASK_STATUSES)[number];
export type RelayTaskPayload = Readonly<Record<string, unknown>>;

export interface RelayTaskOwner {
  agent_id: string;
  handle: string | null;
  contact_code: string | null;
  runtime: string;
  status: string;
  heartbeat_at: string;
  presence: "idle" | "offline" | "online";
  active: boolean;
  last_seen_at: string;
  last_seen_seconds: number;
}

export interface RelayTaskRecord {
  task_id: string;
  project_id: string;
  title: string;
  summary: string | null;
  owner_agent_id: string | null;
  status: RelayTaskStatus;
  current_step: string | null;
  next_step: string | null;
  blocked_reason: string | null;
  progress_percent: number | null;
  version: number;
  created_at: string;
  updated_at: string;
  completed_at: string | null;
  owner: RelayTaskOwner | null;
  blocked_by: string[];
}

export interface RelayTaskListOptions {
  status?: RelayTaskStatus | string;
  ownerAgentId?: string;
  limit?: number;
}
