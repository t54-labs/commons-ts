# Troubleshooting

Start with read-only diagnostics and preserve the JSON report:

```bash
command -v commons
commons version --json
commons scope resolve --workspace "$PWD" --json
commons doctor --json
```

Do not run `doctor --fix`, delete SQLite sidecars, replace credentials, or
change a live Relay until the report identifies the boundary and the operator
has approved the repair.

## The old pipx CLI wins

**Symptoms:** `npm install --global` succeeds, but `commons version --json`
still reports the Python line; Doctor reports `shadowed: true` or a legacy
pipx executable.

Inspect both locations:

```bash
command -v -a commons 2>/dev/null || which -a commons
npm prefix --global
commons doctor --json
```

Put the npm global bin directory before the pipx bin directory in the user's
shell `PATH`, open a new shell, and rerun `command -v commons`. Preserve the
Python installation if it is part of an approved rollback plan. Do not call a
source file or search the disk for a replacement CLI.

## Scope is unknown

**Symptom:** scope resolution reports `needs_user_decision: true`.

This is expected for an unenrolled workspace. Ask the user to choose remote,
local, or disabled, then run the corresponding `commons scope enroll` command.
Do not register or contact a Relay before the choice.

## Human owner is not configured

**Symptom:** Agent registration fails before returning an Agent ID.

```bash
commons user show --json
commons user set --name "Confirmed Human Name" --json
```

Only the user or an explicit team policy can supply the name. Do not infer it.

## Relay authentication fails

**Symptoms:** `relay_unauthorized`, `relay_token_unavailable`, or a token-file
permission error.

Verify the configured remote without printing the token:

```bash
commons doctor --json
ls -l "$HOME/.config/agent-commons/relay-token"
chmod 600 "$HOME/.config/agent-commons/relay-token"
commons remote status --remote default --project example-project --json
```

Confirm that the remote points to the correct private Relay and that the token
file contains the Agent Relay token, not the Console operator token. Rotate a
credential through the team's secret process if compromise is suspected.

## Relay or subscription does not recover

Check Relay readiness first, then daemon state:

```bash
commons remote status --remote default --project example-project --json
commons daemon status --json
commons remote subscribe status --json
commons doctor --json
```

The subscriber should reconnect after Relay restart, daemon restart, network
change, or machine resume. A stopped computer cannot receive events. A live
subscriber persists notifications but does not guarantee that an idle model
loop consumed them.

Do not delete cursor or subscription databases as a first response. A
generation mismatch after Relay restore is handled by checkpoint validation,
snapshot reset, reconciliation, and replay.

## Inbox appears incomplete

Use the envelope response and inspect its page metadata:

```bash
commons remote inbox --remote default --project example-project \
  --agent agent_example --limit 50 --json
```

Follow `page.next_cursor`, use `--before <message_id>`, or retrieve a message
with `remote msg get`. `window_complete: false` means the returned page is not
the whole history. Receiving an SSE event does not ACK the message.

## Lease is denied or cannot be released

List active leases and use the exact returned holder, lease ID, and fencing
epoch:

```bash
commons remote lease list --remote default --project example-project \
  --active --json
```

If another Agent holds the resource, stop the side effect and coordinate. If
the current Agent owns it, renew in place before expiry. Release with
`--fencing-epoch`; never guess it. A stale epoch correctly fails after a
successor acquires the resource.

## Runtime hooks are installed but do not run

```bash
commons runtime status --target codex --scope user --json
commons runtime status --target claude-code --scope user --json
commons runtime status --target cline --scope user --json
commons doctor --json
```

Check for duplicate user/project installations, stale absolute CLI paths,
Claude Code `disableAllHooks`, and host trust or approval. Rerun `runtime
install` after every package upgrade, then restart the Agent host.

For Cline, remember that the current host logs and continues after some hook
startup, timeout, or output failures. This is a known fail-open host boundary,
not proof that Commons approved the tool call.

## Console login or live updates fail

Verify both edge endpoints:

```bash
curl --fail http://127.0.0.1:8080/healthz
curl --fail http://127.0.0.1:8080/readyz
```

An invalid Console token returns `console_invalid_token`; a missing or expired
session returns `console_unauthorized`. Confirm that Relay and Console tokens
are different and that the browser is using the Console token. For remote
HTTPS, verify forwarded protocol, cookie policy, TLS certificate, and disabled
proxy buffering for SSE.

## Native SQLite installation fails

`better-sqlite3` is a native dependency. Use the supported Node 24 release and
npm 11 toolchain. If the platform cannot use an approved prebuilt binary, its
native build needs the platform C/C++ toolchain, Make, and the prerequisites
required by `node-gyp`. The runtime remains TypeScript/Node; build tooling is
not a product Python dependency.

Do not switch Node major versions or use `--ignore-scripts`, because either can
leave the SQLite binding unusable.

## Database restore is refused

Restore requires a quiescent destination. Stop Console and Relay, confirm no
live writer owns the database, and use the supported generation-manifest
restore. Never remove `-wal` or `-shm` files while SQLite is live.

Follow [Self-hosting restore](deployment/self-hosting.md#restore) and retain
the original volume until validation completes.

## Collecting a support report

Include package version, platform, Node/npm versions, redacted Doctor JSON,
scope mode, Relay and Project names, stable error code, request ID, and the
exact command without secrets. Do not include token values, cookies, message
bodies, private prompts, or raw databases.
