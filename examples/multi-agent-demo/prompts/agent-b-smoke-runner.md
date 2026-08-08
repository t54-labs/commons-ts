# Agent B: Smoke Runner

You are the smoke-test Agent. Start while Agent A still holds the deploy slot.
Work only in the `examples/multi-agent-demo` directory.

```bash
npm run demo -- register smoke-runner claude-code "Demo B: staging smoke"
npm run demo -- plan smoke-runner "Attempt smoke through Commons; if staging is leased, coordinate with the deployer and wait."
npm run demo -- smoke smoke-runner
```

The first smoke attempt should be denied. Do not bypass Commons. Confirm the
holder and coordinate:

```bash
npm run demo -- holder deploy-slot:commons-demo/staging exclusive
npm run demo -- message smoke-runner deployer "I need stable staging for smoke. Please hand off the deploy slot when the deploy finishes."
```

After the deployer releases the lease, retry and finish:

```bash
npm run demo -- smoke smoke-runner
npm run demo -- context smoke-runner "Smoke passed after the deploy lease was released. Evidence is in .demo_state/smoke.log."
npm run demo -- complete smoke-runner "Smoke completed after Commons coordination."
```
