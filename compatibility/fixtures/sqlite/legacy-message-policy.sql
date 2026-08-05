-- Source case: test_relay_message_policy_migrates_legacy_rows
-- Expected migration: direct messages become direct_recipient; messages with
-- no recipient become legacy_registered_at_send.
CREATE TABLE messages (
  message_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  sender_agent_id TEXT,
  recipient_agent_id TEXT,
  message_type TEXT NOT NULL DEFAULT 'note',
  body TEXT NOT NULL,
  acked_at TEXT,
  created_at TEXT NOT NULL
);

INSERT INTO messages(
  message_id,
  project_id,
  thread_id,
  sender_agent_id,
  recipient_agent_id,
  message_type,
  body,
  created_at
) VALUES(
  'fixture-direct',
  'fixture-project',
  'fixture-thread-direct',
  'fixture-sender',
  'fixture-reader',
  'note',
  'Synthetic direct fixture',
  '2026-01-01T00:00:00Z'
);

INSERT INTO messages(
  message_id,
  project_id,
  thread_id,
  sender_agent_id,
  recipient_agent_id,
  message_type,
  body,
  created_at
) VALUES(
  'fixture-broadcast',
  'fixture-project',
  'fixture-thread-broadcast',
  'fixture-sender',
  NULL,
  'note',
  'Synthetic broadcast fixture',
  '2026-01-01T00:00:00Z'
);

