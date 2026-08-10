export const LOCAL_SCHEMA_VERSION = 1;

export const LOCAL_SCHEMA = `
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS agents (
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

CREATE TABLE IF NOT EXISTS tasks (
  task_id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  status TEXT NOT NULL,
  owner_agent_id TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS plans (
  plan_id TEXT PRIMARY KEY,
  task_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  summary TEXT,
  body TEXT,
  created_by TEXT,
  created_at TEXT NOT NULL,
  UNIQUE(task_id, version)
);

CREATE TABLE IF NOT EXISTS message_threads (
  thread_id TEXT PRIMARY KEY,
  task_id TEXT,
  subject TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS messages (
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

CREATE TABLE IF NOT EXISTS resources (
  resource_id TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL UNIQUE,
  description TEXT,
  fencing_epoch INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_aliases (
  alias TEXT PRIMARY KEY,
  canonical_id TEXT NOT NULL,
  FOREIGN KEY(canonical_id) REFERENCES resources(canonical_id)
);

CREATE TABLE IF NOT EXISTS leases (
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

CREATE INDEX IF NOT EXISTS idx_leases_resource_state
  ON leases(canonical_resource_id, state, expires_at);

CREATE TABLE IF NOT EXISTS operations (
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

CREATE TABLE IF NOT EXISTS artifacts (
  artifact_id TEXT PRIMARY KEY,
  task_id TEXT,
  artifact_type TEXT NOT NULL,
  visibility TEXT NOT NULL,
  source_path TEXT NOT NULL,
  stored_path TEXT,
  sha256 TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_events (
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

CREATE TABLE IF NOT EXISTS event_outbox (
  event_id INTEGER PRIMARY KEY,
  delivered_at TEXT,
  FOREIGN KEY(event_id) REFERENCES audit_events(event_id)
);

CREATE TABLE IF NOT EXISTS client_requests (
  request_id TEXT PRIMARY KEY,
  response_json TEXT NOT NULL,
  created_at TEXT NOT NULL
);
`;

export const LOCAL_SCHEMA_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  schema_meta: ["key", "value"],
  agents: [
    "agent_id",
    "name",
    "runtime",
    "runtime_version",
    "host",
    "pid",
    "workspace",
    "repo",
    "branch",
    "task_id",
    "capabilities",
    "status",
    "registered_at",
    "heartbeat_at",
    "stale_after_seconds",
  ],
  tasks: ["task_id", "title", "status", "owner_agent_id", "summary", "created_at", "updated_at"],
  plans: ["plan_id", "task_id", "version", "summary", "body", "created_by", "created_at"],
  message_threads: ["thread_id", "task_id", "subject", "created_at"],
  messages: [
    "message_id",
    "thread_id",
    "task_id",
    "sender_agent_id",
    "recipient_agent_id",
    "message_type",
    "body",
    "visibility",
    "acked_at",
    "created_at",
  ],
  resources: ["resource_id", "canonical_id", "description", "fencing_epoch", "created_at", "updated_at"],
  resource_aliases: ["alias", "canonical_id"],
  leases: [
    "lease_id",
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
  operations: [
    "operation_id",
    "lease_id",
    "resource_id",
    "mode",
    "command",
    "state",
    "exit_code",
    "started_at",
    "completed_at",
  ],
  artifacts: [
    "artifact_id",
    "task_id",
    "artifact_type",
    "visibility",
    "source_path",
    "stored_path",
    "sha256",
    "created_at",
  ],
  audit_events: [
    "event_id",
    "event_type",
    "actor_agent_id",
    "task_id",
    "resource_id",
    "payload",
    "prev_hash",
    "event_hash",
    "created_at",
  ],
  event_outbox: ["event_id", "delivered_at"],
  client_requests: ["request_id", "response_json", "created_at"],
};

export const LOCAL_EXTENSION_SCHEMA_VERSION = 1;

export interface LocalExtensionMigration {
  version: number;
  sql: string;
}

export const LOCAL_EXTENSION_MIGRATIONS: readonly LocalExtensionMigration[] = [
  {
    version: 1,
    sql: `
CREATE TABLE IF NOT EXISTS message_policies (
  message_id TEXT PRIMARY KEY,
  audience_policy TEXT NOT NULL,
  captured_at TEXT NOT NULL
);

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

CREATE TABLE IF NOT EXISTS audit_event_attributions (
  event_id INTEGER PRIMARY KEY,
  prev_hash TEXT NOT NULL,
  event_hash TEXT NOT NULL
);

CREATE TRIGGER IF NOT EXISTS commons_ts_message_insert
AFTER INSERT ON messages
BEGIN
  INSERT OR IGNORE INTO message_policies(message_id, audience_policy, captured_at)
  VALUES(
    NEW.message_id,
    CASE
      WHEN NEW.recipient_agent_id IS NULL THEN 'legacy_registered_at_send'
      ELSE 'direct_recipient'
    END,
    NEW.created_at
  );

  INSERT OR IGNORE INTO message_audience(message_id, agent_id, delivered_at)
  SELECT NEW.message_id, NEW.recipient_agent_id, NEW.created_at
  WHERE NEW.recipient_agent_id IS NOT NULL;

  INSERT OR IGNORE INTO message_audience(message_id, agent_id, delivered_at)
  SELECT NEW.message_id, agents.agent_id, NEW.created_at
  FROM agents
  WHERE NEW.recipient_agent_id IS NULL
    AND agents.registered_at <= NEW.created_at
    AND agents.agent_id != COALESCE(NEW.sender_agent_id, '');
END;

CREATE TRIGGER IF NOT EXISTS commons_ts_message_ack
AFTER UPDATE OF acked_at ON messages
WHEN NEW.acked_at IS NOT NULL
  AND (OLD.acked_at IS NULL OR OLD.acked_at != NEW.acked_at)
BEGIN
  INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at)
  SELECT NEW.message_id, NEW.recipient_agent_id, NEW.acked_at
  WHERE NEW.recipient_agent_id IS NOT NULL;

  INSERT OR IGNORE INTO message_receipts(message_id, agent_id, acked_at)
  SELECT NEW.message_id, audience.agent_id, NEW.acked_at
  FROM message_audience AS audience
  WHERE NEW.recipient_agent_id IS NULL
    AND audience.message_id = NEW.message_id;
END;
`,
  },
];

export const LOCAL_EXTENSION_SCHEMA_COLUMNS: Readonly<Record<string, readonly string[]>> = {
  message_policies: ["message_id", "audience_policy", "captured_at"],
  message_audience: ["message_id", "agent_id", "delivered_at"],
  message_receipts: ["message_id", "agent_id", "acked_at"],
  audit_event_attributions: ["event_id", "prev_hash", "event_hash"],
};
