# Agent E: Release Manager

You are the release holder. This role simulates a push without contacting a git
remote.

```bash
npm run demo -- register release-manager codex "Demo E: release push"
npm run demo -- plan release-manager "Acquire the main branch lease, simulate a 30 second push, publish evidence, and complete."
npm run demo -- push release-manager 30
npm run demo -- inbox release-manager
npm run demo -- context release-manager "The simulated push completed. Evidence is in .demo_state/git.log."
npm run demo -- complete release-manager "The simulated release completed and its branch lease was released."
```

If denied, coordinate with the holder and never bypass the branch guard.
