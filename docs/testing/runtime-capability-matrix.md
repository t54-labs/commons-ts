# Runtime capability matrix

## Claim vocabulary

Commons uses four separate claims. They must not be collapsed into "supports
real-time Agent wake-up."

- **Works with:** the runtime can install the canonical Skill, call the Commons
  CLI, register an Agent, use messages/tasks/leases, and process its validated
  hook protocol.
- **Automatic lifecycle:** after explicit installation, the host invokes
  Commons at supported startup, resume, prompt, tool, compaction, or stop
  boundaries. Exact events vary by host.
- **Passive Relay receipt:** `commonsd` holds the durable SSE subscription and
  writes unread attention while the model host is idle. Reconnect and inbox
  reconciliation recover missed events.
- **Model wake:** a stopped model process is launched or an idle session is
  resumed. This is opt-in, host-specific, and different from next-turn
  attention. Commons never claims arbitrary current-turn injection.

## Current matrix

| Capability | Codex | Claude Code | Cline |
| --- | --- | --- | --- |
| Canonical Skill and CLI coordination | Yes | Yes | Yes |
| Installed native lifecycle adapter | Yes, opt-in | Yes, opt-in | Yes, opt-in file hooks |
| Durable supervised Relay receipt | Yes | Yes | Yes |
| Count-only attention at the next supported native turn | Yes | Yes | Yes |
| Message body injected by the lifecycle hook | No | No | No |
| Relay message implicitly ACKed by the hook | No | No | No |
| Inject into the current interactive turn | No | No | No |
| Resume a known idle session automatically | Yes, explicit target and fenced session lock | Yes, explicit target and fenced session lock | No supported non-interactive resume surface in Cline CLI 3.0.51 |
| Start a separate new model run | Yes, explicit opt-in | Yes, explicit opt-in | Yes, explicit opt-in |
| Exact-package macOS/Linux Commons recovery matrix | Pass | Pass | Pass |
| Authenticated model-generated tool-call gate | Pass, Codex `0.147.0-alpha.6.5` | Open | Open |
| Native project trust/re-trust gate | Open | Open, host-specific | Open, host-specific |

"Pass" in the recovery row means the installed package executed that runtime's
native hook protocol while real Commons Relay, daemon, and SQLite processes
were faulted and recovered. It does not mean the corresponding model binary
was authenticated or launched in that matrix.

The Codex authenticated row is a separate opt-in release gate. It installs the
exact npm tarball into an isolated prefix, copies an explicitly selected
private `auth.json` into a temporary `CODEX_HOME`, and launches the real
authenticated Codex binary. Codex generated one protected file edit; the
installed hooks recorded startup, prompt, pre-tool, post-tool, and stop; the
write held an epoch-1 lease; and the Agent ended idle. The gate then released
the fenced lease, removed all seven owned hooks, removed the credential copy,
and deleted the temporary root. Runtime SQLite files passed integrity and did
not retain the randomized prompt sentinel or file body. The run deliberately used
`--dangerously-bypass-hook-trust`, so it does not close the separate native
trust/re-trust gate.

Under [ADR 0043](../adr/0043-claim-scoped-native-host-acceptance.md), the two
`Open` rows are supplemental host evidence, not implicit product claims.
Release acceptance remains blocked by every `Yes` or `Pass` row above, but it
does not require maintainers to provide vendor credentials for capabilities
that Commons does not claim. An exact handler run, fixture, or unauthenticated
host discovery must never be relabelled as an authenticated model action.

## Validated host versions and boundaries

- Codex hook discovery and lifecycle behavior have native evidence for the
  versions recorded in `runtime-codex-hooks.md`. The authenticated exact-package
  gate passes on `0.147.0-alpha.6.5`; automatic new-run/resume research also
  includes the older `0.135.0` surface.
- Claude Code native hook evidence is limited to `2.1.221`; automatic
  new-run/resume capability research currently targets `2.1.226`.
- Cline native file-hook discovery has an isolated `3.0.51` observation. That
  CLI can start an opt-in new run but does not expose a safe non-interactive
  resume-with-prompt command.

Version claims are intentionally narrow. A copied Skill file alone is not
runtime support, and a valid hook callback alone is not proof that a model read
or acted on the resulting attention.

## Delivery behavior after sleep or restart

The Relay inbox and event cursor are authoritative. SSE is only the low-latency
transport. If a machine sleeps, a network changes, a Relay restarts, or a
daemon crashes, `commonsd` reconnects and reconciles the durable inbox. A
message can therefore be received without a polling loop inside the model
conversation.

The model still needs a supported consumption boundary:

1. The default is the next startup, resume, or prompt hook, which injects only
   a count and tells the Agent to inspect Commons.
2. An explicitly configured automatic target may start a new run or resume a
   known idle session where the host safely supports it.
3. An already-running interactive turn is never interrupted or mutated by the
   subscriber.

This separation keeps transport recovery durable without pretending that a
WebSocket or SSE connection is itself an Agent execution loop.
