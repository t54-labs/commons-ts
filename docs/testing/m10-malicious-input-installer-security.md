# M10.6 Malicious-Input and Runtime-Installer Security Gate

Run the local gate from the repository root:

```bash
npm run test:gate:m10:security
```

The gate builds `agent-commons` and runs the production CLI, Relay, SQLite,
filesystem, runtime installers, Console session boundary, proxy client, and
observability code. It does not require a hosted Relay or GitHub Actions.

## Input Matrix

| Boundary | Required behavior | Primary evidence |
| --- | --- | --- |
| Messages and SQLite | Markup, shell syntax, traversal strings, SQL payloads, and terminal controls round-trip only as bound data; schema and integrity remain intact | `malicious-message-security.test.ts` |
| Human terminal output | Untrusted Agent, task, lease, message, cursor, and log fields cannot emit C0/C1 control bytes | `output.test.ts`, `doctor.test.ts` |
| Secrets and logs | Credentials, URL passwords, operational errors, and structured logs remain bounded and redacted | `redaction.test.ts`, `relay-observability.test.ts`, `authenticated-host-support.test.ts` |
| Artifacts and Board paths | Traversal, symlinked roots/files, non-files, and destination escape are rejected without touching external data | `cli-local-artifact.test.ts`, `filesystem-board.test.ts` |
| Runtime command construction | Shell metacharacters remain quoted or exec-form arguments; generated Cline wrappers bound input and fail closed before protected tool calls | `runtime-codex-hooks.test.ts`, `runtime-claude-hooks.test.ts`, `runtime-cline-hooks.test.ts` |
| Cookies and proxy headers | Session cookies are strict, signed, and Secure for verified HTTPS; malformed cookies and untrusted proxy behavior do not bypass authentication | `console-session.test.ts`, `relay-console-http.test.ts`, `remote-client.test.ts` |
| Skill installation | Symlinked destinations/ancestors and unsafe replacement paths are rejected | `install-skill.test.ts` |

Literal Markdown and HTML are retained as message data. The CLI does not
interpret them, and JSON output escapes terminal controls. Console rendering
uses text nodes rather than raw HTML injection. Markdown exports remain
explicitly untrusted reports and must not be treated as executable input.

## Installer Fault Matrix

Codex, Claude Code, and Cline use the owned-file protocol accepted in
[ADR 0028](../adr/0028-cross-runtime-owned-file-transactions.md).

The test seam can stop an operation after lock acquisition, manifest creation,
temporary preparation, quarantine, or publication, and immediately before
replacement/removal validation or lock reclaim/release. The matrix requires:

- the original file after a pre-publish interruption;
- the new file after publication has already become durable;
- a concurrent replacement to remain byte-for-byte unchanged;
- a stale private manifest to recover before the next mutation;
- lock ABA replacements to remain present rather than being unlinked;
- marker-only forgeries to remain user-owned;
- hard-linked, symlinked, foreign-owned, writable-by-others, escaped, or
  directory-replaced paths to fail closed; and
- a clean retry to install every runtime with no transaction debris.

Ownership and permission checks run when the host exposes POSIX user IDs.
Windows executes the same state machine with path/descriptor identity and
single-link checks. The gate intentionally fails on filesystems that cannot
provide exclusive local hard-link publication.

## Acceptance

The gate passes only when every supported local security test succeeds. A
platform-conditioned or frozen-Python comparison skip is reported separately
and cannot hide a failed M10.6 case. The complete core suite, repository checks,
typechecks, documentation checks, and zero-vulnerability npm audit run after
this dedicated gate before the milestone commit.
