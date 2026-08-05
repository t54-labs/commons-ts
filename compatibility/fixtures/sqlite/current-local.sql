-- Source: t54-labs/commons@88fafd0063ecfb66eb8230ffeafa5cbefa2df353
-- Generated from a freshly initialized Python Commons 0.4.0 local database.
-- Synthetic schema fixture; contains no user or production data.
CREATE TABLE schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE agents (
  agent_id TEXT PRIMARY KEY,
  name TEXT,
  runtime TEXT NOT NULL,
  runtime_version TEXT,
  host TEXT,
  pid INTEGER,
  workspace TEXT,
  repo TEXT,
  branch TEXT,
  task_id TEXT,
  capabilities TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'online',
  registered_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  stale_after_seconds INTEGER NOT NULL DEFAULT 90
);
CREATE TABLE tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  owner_agent_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE plans (
  plan_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  summary TEXT,
  body TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(task_id, version)
);
CREATE TABLE message_threads (
  thread_id TEXT PRIMARY KEY,
  task_id TEXT,
  subject TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  task_id TEXT,
  sender_agent_id TEXT,
  recipient_agent_id TEXT,
  message_type TEXT NOT NULL DEFAULT 'note',
  body TEXT NOT NULL,
  visibility TEXT NOT NULL DEFAULT 'workspace',
  acked_at TEXT,
  created_at TEXT NOT NULL,
  FOREIGN KEY(thread_id) REFERENCES message_threads(thread_id)
);
CREATE TABLE resources (
  resource_id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL UNIQUE,
  description TEXT,
  fencing_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE resource_aliases (
  alias TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  FOREIGN KEY(canonical_id) REFERENCES resources(canonical_id)
);
CREATE TABLE leases (
  lease_id TEXT PRIMARY KEY,
  resource_id TEXT NOT NULL,
  canonical_resource_id TEXT NOT NULL,
  mode TEXT NOT NULL,
  holder_agent_id TEXT,
  reason TEXT,
  state TEXT NOT NULL,
  fencing_epoch INTEGER NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at REAL NOT NULL,
  released_at TEXT,
  FOREIGN KEY(canonical_resource_id) REFERENCES resources(canonical_id)
);
CREATE INDEX idx_leases_resource_state
  ON leases(canonical_resource_id, state, expires_at);
CREATE TABLE operations (
  operation_id TEXT PRIMARY KEY,
  lease_id TEXT,
  resource_id TEXT,
  mode TEXT,
  command TEXT,
  state TEXT NOT NULL,
  exit_code INTEGER,
  started_at TEXT NOT NULL,
  completed_at TEXT
);
CREATE TABLE artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT,
  artifact_type TEXT NOT NULL,
  visibility TEXT NOT NULL,
  source_path TEXT NOT NULL,
  stored_path TEXT,
  sha256 TEXT,
  created_at TEXT NOT NULL
);
CREATE TABLE audit_events (
  event_id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_type TEXT NOT NULL,
  actor_agent_id TEXT,
  task_id TEXT,
  resource_id TEXT,
  payload TEXT NOT NULL,
  prev_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE event_outbox (
  event_id INTEGER PRIMARY KEY,
  delivered_at TEXT,
  FOREIGN KEY(event_id) REFERENCES audit_events(event_id)
);
CREATE TABLE client_requests (
  request_id TEXT PRIMARY KEY,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
