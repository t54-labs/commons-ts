# Upgrading and rollback

Upgrade the TypeScript client and self-hosted Relay as separate changes. Keep
the previous exact tarball, image digests, configuration, and verified backup
until the team's rollback window closes.

This guide is for independent TypeScript adopters. It is not a T54 production
migration and does not retire or deprecate the Python implementation or PyPI
package.

## Client upgrade from an exact tarball

1. Obtain the new tarball, `SHA256SUMS`, and `RELEASE-CANDIDATE.json` from the
   release owner.
2. Verify them in a neutral directory.
3. Record `command -v commons`, `commons version --json`, and
   `commons doctor --json` before the change.
4. Retain the previous exact tarball.
5. Install the new tarball by absolute path.
6. Refresh all Skills from that package.
7. Reinstall every enabled runtime adapter so its absolute Node and CLI paths
   point to the new package.
8. Restart Agent hosts and run strict Doctor plus a local smoke test.

```bash
cd /tmp/commons-upgrade
shasum -a 256 --check SHA256SUMS
npm install --global "$PWD/agent-commons-0.5.0-alpha.3.tgz"
commons install-skill --target all --scope user --json
commons runtime install --target codex --scope user --json
commons runtime install --target claude-code --scope user --json
commons runtime install --target cline --scope user --json
commons doctor --strict --json
```

Install only the adapters the team had already enabled. Do not introduce a new
host integration as an incidental upgrade.

If a pipx Commons executable remains on the workstation, ensure the npm global
bin directory is first in `PATH`. Package install and command resolution are
different facts.

## Client rollback

Remove marker-owned runtime handlers before replacing or uninstalling the
package, install the retained previous tarball, refresh its Skills and runtime
handlers, restart Agent hosts, then run Doctor.

```bash
commons runtime uninstall --target codex --scope user --json
commons runtime uninstall --target claude-code --scope user --json
commons runtime uninstall --target cline --scope user --json
npm install --global /path/to/retained/previous-agent-commons.tgz
commons install-skill --target all --scope user --json
```

Commons uninstall intentionally preserves `~/.commons` and copied Skills.
State rollback is a separate compatibility decision; do not delete current
state to make an older client start.

## Relay and Console upgrade

Follow the exact-artifact Compose process in
[Self-hosting](deployment/self-hosting.md):

1. build images from one verified retained candidate and matching Console
   bundle;
2. record package digest, image IDs, current source identity, and Compose
   configuration;
3. create an online generation backup and copy the manifest plus generations
   to independent storage;
4. rehearse restore on a copied volume;
5. stop gracefully, start the new images against the durable `/data` volume,
   and verify liveness, readiness, Agent discovery, audit, subscriptions, and
   a real message/lease flow;
6. keep the old image digests and untouched backup until acceptance.

Do not rebuild a package during deployment. Containers must consume the exact
tarball that passed release-candidate verification.

## Relay rollback

Stop Console and Relay. If the prior image supports the current schema, start
the recorded image digests against the unchanged volume and run the full
readiness checks. If state must be restored, use the supported restore command
against the exact pre-upgrade generation while services are stopped, then
restart the prior images.

Never overwrite a live main SQLite file or delete live WAL/SHM sidecars. Record
the rollback reason, selected generation digest, image digests, and validation
evidence.

## Existing duplicate Project recovery

Project identifiers and display names are resolved through the same
case-folded whitespace/underscore/hyphen normalization used by the Python
Relay. New requests therefore reuse the earliest-created matching Project.
This lookup does not merge or rewrite duplicate Project rows that already own
durable state.

Treat any future deduplication as a versioned data migration, not as an
operator SQL shortcut:

1. stop every Relay writer and retain a verified generation backup;
2. discover each normalized collision set and choose its canonical Project,
   aborting on Agent, task, resource, lease, or message identity conflicts
   instead of overwriting either record;
3. prove the migration on a restored copy, remapping every Project foreign key
   in one foreign-key-enabled transaction, including Agents, messages,
   resources, leases, audit events, tasks, and task dependencies;
4. rebuild and verify the audit hash chain and reset generation-bound event
   cursors because changing historical Project attribution changes their
   integrity identity;
5. run SQLite integrity and foreign-key checks plus Agent discovery, inbox,
   task, lease-fencing, Console, audit, backup, and restore acceptance before
   reopening writes; and
6. rehearse rollback by restoring the untouched backup and revalidating its
   original audit chain and event stream. Do not attempt a reverse SQL merge.

Until such a migration ships with its forward and rollback tests, retain the
existing rows. The resolver prevents new spelling variants from creating more
namespaces without silently combining historical coordination state.

## Optional import from compatible Python state

Import exists only for adopter-controlled teams that deliberately move a
compatible Commons 0.4 state set to this TypeScript implementation. There is no
blanket production migration command and no authorization to import T54 data.

Use a maintenance window:

1. identify the exact Python version and state paths;
2. stop every Python and TypeScript writer for that state;
3. retain an untouched Python installation and complete source backup as the
   rollback point;
4. copy the complete compatible state into an isolated adopter-owned location,
   preserving private ownership and permissions;
5. point a clean TypeScript installation at the copy, not the original;
6. run Doctor, audit verification, local or Relay compatibility smoke, Agent
   discovery, inbox pagination, tasks, leases, and backup/restore;
7. allow only one implementation to write the accepted state at a time;
8. expand adoption only after rollback has been rehearsed.

For local workstations, the compatible files live under `COMMONS_HOME`; test
the copied home with the npm CLI first. For a Relay, use the stopped database
or stopped legacy volume and the `/data` migration process described in
[Self-hosting](deployment/self-hosting.md#migrate-an-earlier-prerelease-volume),
adapted to the adopter's source layout.

Python/TypeScript mixed-process behavior is tested for the declared 0.4 line,
but compatibility is not permission for concurrent uncontrolled writers or a
claim about future schemas. The exact oracle boundary is documented in
[Frozen Python oracle](testing/python-oracle-boundary.md).
