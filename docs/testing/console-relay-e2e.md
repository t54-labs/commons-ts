# Console Relay E2E

The Console acceptance gate runs the imported React and Phaser application
against a real TypeScript Relay process and a real isolated SQLite database.
No Python server, response mock, or filesystem Board supplies the application
data.

## Test topology

1. `apps/console/e2e/fixture-server.ts` creates an isolated Commons home.
2. `seedConsoleFixture` uses Relay store operations to register 60 Agents across
   two Projects, create tasks, send direct and broadcast messages, acknowledge a
   direct message, and acquire and release leases.
3. The packaged Fastify Relay listens on loopback port 8766 with separate fixture
   Relay and Console tokens.
4. Vite proxies `/v1` from loopback port 5173 to that Relay.
5. Playwright drives Chromium at desktop and mobile viewports.

The stable fixture counts match the normalized frozen Python fixture: four
active Agents out of 60 registered, three active Agents in `commons-team`, one
active Agent in `platform-api`, four active tasks, one blocked task, one active
lease, three broadcasts, and one direct message.

## Coverage

The browser suite verifies workspace and project navigation, directory views,
UTC activity pagination, Phaser canvas pixels and animation-frame changes,
collision metadata, random navigation, foreground occlusion, fullscreen,
district pagination beyond six Projects, direct/broadcast separation,
large-project pagination, stale-response suppression, SSE updates, and mobile
overflow bounds.

The Relay suite separately verifies the HMAC session cookie, loopback and proxy
`Secure` policy, team-token default, optional separate Console token, every
read-only route, global and project SSE replay, stable errors, and schema
validation. OpenAPI and JSON Schema artifacts are freshness-checked.

## Commands

```bash
npm run test:console:relay --workspace agent-commons
npm run test:e2e --workspace @agent-commons/console
npm run test:gate:m9:console
```

The `M9 Console` GitHub Actions workflow installs the pinned Chromium build and
runs the same aggregate gate on every pull request and `main` push.

Playwright owns and stops both loopback servers. The fixture process also closes
the Relay, closes SQLite, and removes its temporary home on `SIGINT` or
`SIGTERM`. This gate does not deploy or mutate a production Relay.
