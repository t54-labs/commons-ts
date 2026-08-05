-- Apply after current-relay.sql.
-- Source case: test_relay_resource_migration_rejects_active_collision
-- Expected migration: fail with resource_migration_conflict and retain both
-- active leases. The expires_at value is intentionally far in the future.
INSERT INTO resources(
  project_id,
  canonical_id,
  fencing_epoch,
  created_at,
  updated_at
) VALUES(
  'fixture-project',
  'DEPLOY-SLOT:Fixture//Staging/',
  4,
  '2026-01-01T00:00:00Z',
  '2026-01-01T00:00:00Z'
);

INSERT INTO resources(
  project_id,
  canonical_id,
  fencing_epoch,
  created_at,
  updated_at
) VALUES(
  'fixture-project',
  'deploy-slot:fixture/staging',
  7,
  '2026-01-01T00:00:00Z',
  '2026-01-01T00:00:00Z'
);

INSERT INTO leases(
  lease_id,
  project_id,
  resource_id,
  canonical_resource_id,
  mode,
  holder_agent_id,
  state,
  fencing_epoch,
  acquired_at,
  expires_at
) VALUES(
  'fixture-lease-legacy',
  'fixture-project',
  'DEPLOY-SLOT:Fixture//Staging/',
  'DEPLOY-SLOT:Fixture//Staging/',
  'exclusive',
  'fixture-legacy-holder',
  'active',
  4,
  '2026-01-01T00:00:00Z',
  4102444800
);

INSERT INTO leases(
  lease_id,
  project_id,
  resource_id,
  canonical_resource_id,
  mode,
  holder_agent_id,
  state,
  fencing_epoch,
  acquired_at,
  expires_at
) VALUES(
  'fixture-lease-canonical',
  'fixture-project',
  'deploy-slot:fixture/staging',
  'deploy-slot:fixture/staging',
  'exclusive',
  'fixture-canonical-holder',
  'active',
  7,
  '2026-01-01T00:00:00Z',
  4102444800
);

