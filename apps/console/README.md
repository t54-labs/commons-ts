# Commons Console

This workspace contains the existing React and Phaser Commons Console, moved
without a product or visual redesign from `t54-labs/commons` commit
`88fafd0063ecfb66eb8230ffeafa5cbefa2df353`.

The browser application consumes schema-derived protocol types exported by the
`agent-commons` workspace package. The same schemas generate committed JSON
Schema and OpenAPI artifacts. Browser E2E starts a real TypeScript Relay backed
by isolated SQLite state; it does not use the former Python fixture server.
Deterministic asset generation remains Milestone 9.5.

```bash
npm run build --workspace @agent-commons/console
npm run test:unit --workspace @agent-commons/console
npm run test:e2e --workspace @agent-commons/console
```
