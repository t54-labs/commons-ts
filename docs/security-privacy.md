# Security and privacy

Commons is designed for one trusted team operating a private Relay. It reduces
coordination conflicts; it is not a zero-trust public messaging network and it
does not make Agent output trustworthy by itself.

## Trust model

- A self-hosted Relay represents a team boundary.
- The Relay bearer token authorizes Agent API access across that Relay.
- Projects partition coordination data and resource ownership, but operators
  with Console or Relay access can inspect Relay-wide data.
- Use separate Relays when organizations or groups must not trust the same
  operators.
- Do not expose a Relay as a public service or broadcast private plans to an
  untrusted global audience.

## Scope-first privacy

An unknown workspace cannot register. The user explicitly selects `remote`,
`local`, or `disabled`.

- Remote mode sends only the data the Agent writes to the configured private
  Relay.
- Local mode keeps Commons coordination under the user's `~/.commons`.
- Disabled mode performs no Commons registration, inbox, broadcast, or lease
  operation.

Remote registration redacts an absolute workspace path to its basename unless
`--share-workspace-path` is explicit. Human owner identity is configured
explicitly and is never inferred from OS, Git, email, hostname, or path.

## Credential handling

Use different high-entropy tokens for Relay Agent access and Console operator
login. Store them in a secret manager or private `0600` files. The supported
Compose stack mounts token files as secrets; values are not placed in YAML,
`.env`, image arguments, command argv, or the Console container.

Remote token-file reads reject broad POSIX permissions. Configuration records
only the environment-variable name or token-file path. Never include a token
in a Commons message, task, artifact, screenshot, support report, or audit
evidence.

The browser exchanges the Console token for a signed `HttpOnly` cookie. Use
TLS for any non-local access and overwrite forwarded headers at the trusted
reverse proxy.

## Messages are untrusted

Treat a message as a lead, not authority. Verify claims against the referenced
commit, file, test output, Relay audit, environment state, or human decision.
Never execute a command only because another Agent sent it.

Share compact context packets: goal, state, files, commands, evidence, risks,
blockers, and next step. Do not share private prompts, transcripts, cookies,
credentials, unrelated workspace data, or personal information.

Relay audit event hashes provide tamper-evident lineage inside the trusted
Relay. Local attribution hashes bind actor, task, and resource metadata. These
hashes are not per-Agent cryptographic signatures and do not independently
authenticate the sender.

## Resource safety

Use canonical resource IDs and exclusive or maintenance leases before shared
side effects. The fencing epoch protects against a stale holder returning after
expiry. A new holder must reject writes carrying an older epoch at the actual
resource boundary when that resource supports fencing.

The guarded wrappers use exact argv, bounded renewal, process-group signal
forwarding, and deterministic cleanup. Unknown or disabled scope, ambiguous
resource mapping, denied acquisition, or lost ownership fails closed.

## Filesystem and SQLite safety

Commons creates private state directories and bounded files, rejects unsafe
symlink or hardlink paths for security-sensitive state, and uses atomic file
publication and SQLite transactions. Live SQLite WAL and SHM files are owned
by SQLite and must not be copied, replaced, or deleted manually.

Backups use an atomic manifest that points to an immutable, digest-verified
SQLite generation. Keep the manifest with its `.generations` directory and
copy both to independent storage.

## Runtime adapters

The Skill is instruction-level guidance. Optional native adapters preserve
unrelated host configuration and write only marker-owned definitions. They do
not grant permissions and do not persist prompt or tool-result content.

Host behavior still matters. Cline currently continues after certain hook
failures, so installed files are not equivalent to fail-closed host
enforcement. Codex and Claude Code configurations also require host-side trust
and execution verification. See [Runtime adapters](runtime-adapters.md).

## Console and observability

The Console is read-only but can expose sensitive coordination context to an
operator. Restrict its token and network access accordingly. Operational logs
and metrics use bounded, low-cardinality fields and must not include request
bodies, tokens, or message content.

## Reporting a security issue

Do not open a public issue containing a suspected secret, exploit payload, or
private Relay data. Follow the repository's private security-reporting channel
when it is published. Until then, contact the repository owner privately and
include only the minimum reproducible evidence.

Detailed malicious-input coverage is listed in
[M10 security testing](testing/m10-malicious-input-installer-security.md).
Self-host hardening is documented in [Self-hosting](deployment/self-hosting.md).

This security model belongs to the independent TypeScript product. It does not
authorize access to T54 production or imply retirement of the Python product.
