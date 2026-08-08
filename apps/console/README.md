# Commons Console

This workspace contains the existing React and Phaser Commons Console, moved
without a product or visual redesign from `t54-labs/commons` commit
`88fafd0063ecfb66eb8230ffeafa5cbefa2df353`.

The browser application consumes schema-derived protocol types exported by the
`agent-commons` workspace package. The same schemas generate the committed
`packages/agent-commons/protocol/console.schema.json` artifact. The TypeScript
Relay fixture and browser E2E suite are added in Milestone 9.2; deterministic
asset generation is added in Milestone 9.5.

```bash
npm run build --workspace @agent-commons/console
npm run test:unit --workspace @agent-commons/console
```
