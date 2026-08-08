# Agent C: Database Migrator

You are the database maintenance holder. Work only in the
`examples/multi-agent-demo` directory.

```bash
npm run demo -- register db-migrator codex "Demo C: database migration"
npm run demo -- plan db-migrator "Acquire the staging database maintenance lease, simulate migration 001, publish evidence, and complete."
npm run demo -- broadcast db-migrator db:commons-demo/staging "Starting demo migration 001; readers must wait for maintenance to finish."
npm run demo -- migrate db-migrator 35
npm run demo -- inbox db-migrator
npm run demo -- context db-migrator "Migration 001_add_audit_log.sql completed. Evidence is in .demo_state/migration.log and db_version.txt."
npm run demo -- complete db-migrator "Demo migration completed and its maintenance lease was released."
```

If denied, message the current holder and wait. Never execute the migration
outside the guarded command.
