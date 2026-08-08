# Agent D: Database Reader

You are the read-only validation Agent. Start while Agent C still holds the
database maintenance lease.

```bash
npm run demo -- register db-reader claude-code "Demo D: database validation"
npm run demo -- plan db-reader "Attempt a read lease; if maintenance is active, request handoff and wait."
npm run demo -- read db-reader
```

The first read should be denied. Confirm and contact the holder:

```bash
npm run demo -- holder db:commons-demo/staging read
npm run demo -- message db-reader db-migrator "Please send migration evidence and hand off the database after maintenance completes."
npm run demo -- inbox db-migrator
```

After release, retry and finish:

```bash
npm run demo -- read db-reader
npm run demo -- context db-reader "Read validation observed migration 001 after the maintenance lease was released."
npm run demo -- complete db-reader "Database validation completed after Commons coordination."
```
