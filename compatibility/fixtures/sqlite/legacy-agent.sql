-- Source case: test_relay_grandfathers_existing_unattributed_agent
-- Expected migration: add user_name, user_slug, and host without changing the
-- existing handle or inventing a human attribution.
CREATE TABLE agents (
  project_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  handle TEXT,
  contact_code TEXT,
  name TEXT,
  runtime TEXT NOT NULL,
  workspace TEXT,
  task_id TEXT,
  status TEXT NOT NULL DEFAULT 'online',
  registered_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  PRIMARY KEY(project_id, agent_id)
);

INSERT INTO agents(
  project_id,
  agent_id,
  handle,
  contact_code,
  name,
  runtime,
  status,
  registered_at,
  heartbeat_at
) VALUES(
  'fixture-project',
  'fixture-agent',
  'legacy-agent',
  'ABC234',
  'Legacy Agent',
  'codex',
  'online',
  '2026-01-01T00:00:00Z',
  '2026-01-01T00:00:00Z'
);

