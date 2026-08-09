export const RELAY_SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS relay_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS projects (
  project_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  handle TEXT,
  contact_code TEXT,
  name TEXT,
  user_name TEXT,
  user_slug TEXT,
  runtime TEXT NOT NULL,
  host TEXT,
  workspace TEXT,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'online',
  registered_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  PRIMARY KEY(project_id, agent_id)
);

CREATE TABLE IF NOT EXISTS messages (
  message_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  sender_agent_id TEXT,
  recipient_agent_id TEXT,
  message_type TEXT NOT NULL DEFAULT 'note',
  audience_policy TEXT NOT NULL DEFAULT 'legacy_registered_at_send',
  body TEXT NOT NULL,
  acked_at TEXT,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_messages_inbox
  ON messages(project_id, recipient_agent_id, acked_at, created_at);

CREATE INDEX IF NOT EXISTS idx_messages_project_sender
  ON messages(project_id, sender_agent_id);

CREATE TABLE IF NOT EXISTS message_audience (
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  PRIMARY KEY(message_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_message_audience_agent
  ON message_audience(agent_id, message_id);

CREATE TABLE IF NOT EXISTS message_receipts (
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  acked_at TEXT NOT NULL,
  PRIMARY KEY(message_id, agent_id)
);

CREATE INDEX IF NOT EXISTS idx_message_receipts_agent
  ON message_receipts(agent_id, acked_at, message_id);

CREATE INDEX IF NOT EXISTS idx_agents_project_activity
  ON agents(project_id, status, heartbeat_at);

CREATE TABLE IF NOT EXISTS resources (
  project_id TEXT NOT NULL,
  canonical_id TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(project_id, canonical_id)
);

CREATE TABLE IF NOT EXISTS leases (
  lease_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  canonical_resource_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  holder_agent_id TEXT,
  reason TEXT,
  state TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at REAL NOT NULL,
  released_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_relay_leases_resource_state
  ON leases(project_id, canonical_resource_id, state, expires_at);

CREATE INDEX IF NOT EXISTS idx_relay_leases_project_holder
  ON leases(project_id, holder_agent_id, state, expires_at);

CREATE TABLE IF NOT EXISTS audit_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  event_type TEXT NOT NULL,
  actor_agent_id TEXT,
  resource_id TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_audit_project_event
  ON audit_events(project_id, event_id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_created_at
  ON audit_events(created_at, event_id DESC);

CREATE INDEX IF NOT EXISTS idx_audit_project_created_at
  ON audit_events(project_id, created_at, event_id DESC);

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT,
  owner_agent_id TEXT,
  status TEXT NOT NULL DEFAULT 'created',
  current_step TEXT,
  next_step TEXT,
  blocked_reason TEXT,
  progress_percent INTEGER,
  version INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  completed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_tasks_project_status
  ON tasks(project_id, status, updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_tasks_project_owner
  ON tasks(project_id, owner_agent_id, updated_at DESC);

CREATE TABLE IF NOT EXISTS task_dependencies (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  blocked_by_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id, task_id, blocked_by_task_id)
);
`;

export const RELAY_SCHEMA_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  relay_meta: ["key", "value"],
  projects: [
    "project_id",
    "display_name",
    "description",
    "created_at",
    "updated_at",
    "last_activity_at",
  ],
  agents: [
    "project_id",
    "agent_id",
    "handle",
    "contact_code",
    "name",
    "user_name",
    "user_slug",
    "runtime",
    "host",
    "workspace",
    "task_id",
    "status",
    "registered_at",
    "heartbeat_at",
  ],
  messages: [
    "message_id",
    "project_id",
    "thread_id",
    "sender_agent_id",
    "recipient_agent_id",
    "message_type",
    "audience_policy",
    "body",
    "acked_at",
    "created_at",
  ],
  message_audience: ["message_id", "agent_id", "delivered_at"],
  message_receipts: ["message_id", "agent_id", "acked_at"],
  resources: [
    "project_id",
    "canonical_id",
    "fencing_epoch",
    "created_at",
    "updated_at",
  ],
  leases: [
    "lease_id",
    "project_id",
    "resource_id",
    "canonical_resource_id",
    "mode",
    "holder_agent_id",
    "reason",
    "state",
    "fencing_epoch",
    "acquired_at",
    "expires_at",
    "released_at",
  ],
  audit_events: [
    "event_id",
    "project_id",
    "event_type",
    "actor_agent_id",
    "resource_id",
    "payload",
    "created_at",
  ],
  tasks: [
    "task_id",
    "project_id",
    "title",
    "summary",
    "owner_agent_id",
    "status",
    "current_step",
    "next_step",
    "blocked_reason",
    "progress_percent",
    "version",
    "created_at",
    "updated_at",
    "completed_at",
  ],
  task_dependencies: ["project_id", "task_id", "blocked_by_task_id", "created_at"],
};

export const RELAY_MIGRATION_MARKERS = [
  "message_audience_backfill_v1",
  "message_receipts_backfill_v2",
  "event_hash_chain_v3",
] as const;

export const RELAY_SCHEMA_VERSION_KEY = "typescript_schema_version";
export const RELAY_SCHEMA_VERSION = 1;
