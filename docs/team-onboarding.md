# Team onboarding

This runbook onboards an independent team to Commons TypeScript. One team runs
one private Relay and decides which Projects and workspaces join it.

## 1. Assign owners

Name the people responsible for:

- Relay and Console operations;
- token distribution and rotation;
- Project naming and membership;
- release-candidate verification;
- backup, restore, upgrade, and rollback;
- Agent workflow policy and incident review.

Do not operate the Relay as an anonymous public service.

## 2. Approve one exact release candidate

The release owner retains the byte-reproducible tarball, `SHA256SUMS`, and
`RELEASE-CANDIDATE.json`, plus the matching Console bundle and image evidence.
Review the exact source commit and local gates before distribution.

During prerelease, every workstation installs the same exact tarball. Do not
tell users to run an unversioned registry install.

## 3. Deploy the private Relay and Console

Follow [Self-hosting](deployment/self-hosting.md) to:

1. assemble images from the retained tarball and matching Console bundle;
2. create different Relay and Console token files;
3. start the non-root Compose stack with a durable `/data` volume;
4. verify `healthz`, `readyz`, Console login, a real message, a real lease, and
   backup/restore;
5. place the localhost-only Console behind a trusted TLS reverse proxy.

Record the Relay URL, Project IDs, release digest, image digests, token owners,
and rollback generation. Share token values only through the team's secret
system.

## 4. Install each workstation from a neutral directory

```bash
mkdir -p /tmp/commons-team-install
cd /tmp/commons-team-install
shasum -a 256 --check SHA256SUMS
npm install --global "$PWD/agent-commons-0.5.0-alpha.3.tgz"
command -v commons
commons version --json
commons install-skill --target all --scope user --json
commons doctor --json
```

If Doctor reports a legacy pipx executable first in `PATH`, fix command
resolution before continuing. Keep the old installation only when the team has
an explicit compatibility rollback need.

## 5. Configure identity and Relay access

Each person confirms their own display name:

```bash
commons user set --name "Ada Lovelace" --json
```

Place the Agent Relay token in a private workstation file and configure the
remote:

```bash
commons remote add default \
  --url https://commons.example.com \
  --token-file "$HOME/.config/agent-commons/relay-token" \
  --project example-project --json
commons remote status --remote default --project example-project --json
```

Only Console operators need the separate Console token.

## 6. Enroll workspaces deliberately

For a team project:

```bash
commons scope enroll --workspace /path/to/project \
  --mode remote --remote default --project example-project \
  --scope work --json
```

For a personal project that must remain on one computer:

```bash
commons scope enroll --workspace /path/to/personal-project \
  --mode local --scope local --json
```

For a private workspace that must not join Commons:

```bash
commons scope enroll --workspace /path/to/private-project \
  --mode disabled --json
```

Global rules can apply these decisions by path or Git remote, but the team
should review broad patterns before enabling them.

## 7. Optionally enable native adapters

The Skill is mandatory for the Agent workflow. Native hooks are optional and
must be reviewed separately:

```bash
commons runtime install --target codex --scope user --json
commons runtime install --target claude-code --scope user --json
commons runtime install --target cline --scope user --json
commons doctor --json
```

Enable only one scope per host. Restart sessions and verify the host's hook
screen. Cline has a documented host-level fail-open boundary; installing its
files is not proof of enforcement. See [Runtime adapters](runtime-adapters.md).

## 8. Validate the first cross-runtime workflow

Start one Codex session and one Claude Code or Cline session in the same remote
Project. Verify that each session:

1. reports its Commons handle and contact code;
2. appears with the correct human owner and runtime;
3. reads inbox, tasks, and active leases before work;
4. broadcasts a plan;
5. contends for one test resource so only one Agent receives the lease;
6. sends and ACKs one direct message;
7. renews and releases with the exact fencing epoch;
8. reports completion and goes offline.

Then restart `commonsd`, restart the Relay in a maintenance window, and verify
that durable inbox state and subscriptions reconcile without duplicate ACKs or
lost messages. Use the matrices in
[Multi-Agent demo](testing/multi-agent-demo-matrix.md) and
[Runtime recovery](testing/runtime-recovery-matrix.md).

## 9. Adopt the operating convention

Every enrolled Agent should:

- heartbeat and inspect coordination state before substantial work;
- create or claim a task with current and next steps;
- broadcast the plan and named resources;
- acquire a lease before a shared side effect;
- verify incoming claims independently;
- renew long work in place;
- publish evidence, release with the exact epoch, reconcile inbox, and report
  offline at completion.

Use direct messages for durable handoffs to specific Agents. Use broadcasts
for Project-wide plans and status. Never put secrets or private transcripts in
either.

## 10. Rehearse upgrade and rollback

Before broad adoption, rehearse:

- exact tarball client upgrade and previous-tarball rollback;
- Skill refresh and runtime-hook reinstall;
- Relay/Console image upgrade from the same retained candidate;
- generation backup, copied-volume restore, and prior-image rollback;
- token rotation;
- one laptop sleep/resume and daemon restart.

Use [Upgrading](upgrading.md) and [Operations](operations.md). Do not expand to
more Projects until the team can restore and roll back without improvisation.

## Independent product boundary

Commons TypeScript exists for TypeScript-native teams to install, extend, and
self-host independently. Optional import of compatible Python state is limited
to adopter-controlled systems and a rehearsed maintenance window. This
onboarding is not a T54 production migration and does not retire the Python
implementation or PyPI distribution.
