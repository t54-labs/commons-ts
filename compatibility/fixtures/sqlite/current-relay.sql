-- Source: t54-labs/commons@88fafd0063ecfb66eb8230ffeafa5cbefa2df353
-- Generated from a freshly initialized Python Commons 0.4.0 Relay database.
-- Synthetic schema fixture; contains no user or production data.
CREATE TABLE relay_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE projects (
  project_id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  description TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL
);
CREATE TABLE agents (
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
CREATE TABLE messages (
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
CREATE INDEX idx_messages_inbox
  ON messages(project_id, recipient_agent_id, acked_at, created_at);
CREATE INDEX idx_messages_project_sender
  ON messages(project_id, sender_agent_id);
CREATE TABLE message_audience (
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  delivered_at TEXT NOT NULL,
  PRIMARY KEY(message_id, agent_id)
);
CREATE INDEX idx_message_audience_agent
  ON message_audience(agent_id, message_id);
CREATE TABLE message_receipts (
  message_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  acked_at TEXT NOT NULL,
  PRIMARY KEY(message_id, agent_id)
);
CREATE INDEX idx_message_receipts_agent
  ON message_receipts(agent_id, acked_at, message_id);
CREATE INDEX idx_agents_project_activity
  ON agents(project_id, status, heartbeat_at);
CREATE TABLE resources (
  project_id TEXT NOT NULL,
  canonical_id TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  PRIMARY KEY(project_id, canonical_id)
);
CREATE TABLE leases (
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
CREATE INDEX idx_relay_leases_resource_state
  ON leases(project_id, canonical_resource_id, state, expires_at);
CREATE INDEX idx_relay_leases_project_holder
  ON leases(project_id, holder_agent_id, state, expires_at);
CREATE TABLE audit_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT,
  event_type TEXT NOT NULL,
  actor_agent_id TEXT,
  resource_id TEXT,
  payload TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX idx_audit_project_event
  ON audit_events(project_id, event_id DESC);
CREATE INDEX idx_audit_created_at
  ON audit_events(created_at, event_id DESC);
CREATE INDEX idx_audit_project_created_at
  ON audit_events(project_id, created_at, event_id DESC);
CREATE TABLE tasks (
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
CREATE INDEX idx_tasks_project_status
  ON tasks(project_id, status, updated_at DESC);
CREATE INDEX idx_tasks_project_owner
  ON tasks(project_id, owner_agent_id, updated_at DESC);
CREATE TABLE task_dependencies (
  project_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  blocked_by_task_id TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(project_id, task_id, blocked_by_task_id)
);
CREATE UNIQUE INDEX idx_agents_handle
          ON agents(project_id, handle)
          WHERE handle IS NOT NULL
        ;
CREATE UNIQUE INDEX idx_agents_contact_code
          ON agents(project_id, contact_code)
          WHERE contact_code IS NOT NULL
        ;
