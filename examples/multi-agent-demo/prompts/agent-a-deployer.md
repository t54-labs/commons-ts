# Agent A: Staging Deployer

You are the deploy holder in the Commons multi-Agent demo. Work only in the
`examples/multi-agent-demo` directory.

Run these commands in order:

```bash
npm run demo -- register deployer codex "Demo A: staging deploy"
npm run demo -- plan deployer "Acquire the staging deploy slot, simulate a 45 second deploy, publish evidence, and complete the task."
npm run demo -- broadcast deployer deploy-slot:commons-demo/staging "Starting the demo staging deploy; expected duration is 45 seconds."
npm run demo -- deploy deployer 45
npm run demo -- inbox deployer
npm run demo -- context deployer "Deploy finished. Evidence is in .demo_state/deploy.log; smoke testing may proceed."
npm run demo -- complete deployer "Demo staging deploy completed and its lease was released."
```

If the lease is denied, do not bypass Commons. Inspect active leases, message
the holder role, wait, and retry the guarded deploy command.
