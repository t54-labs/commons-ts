# ADR 0001: Node.js 24 LTS and ESM

- Status: Accepted
- Date: 2026-08-05
- Roadmap: M1.1

## Context

Commons needs one production runtime for its CLI, daemon, Relay, compatibility
tools, examples, and server-side test fixtures. The Console and video already
use the Node ecosystem. The runtime must support modern TypeScript output,
native SQLite packages, abortable network/process operations, and macOS/Linux
global installation.

At decision time:

- Node 24 is the latest LTS line;
- Node 26 is Current rather than LTS;
- the implementation environment provides Node 24.14.0 for verification;
- the user's default shell Node is older and must not be treated as proof of
  target-runtime support;
- Node 24 `node:sqlite` remains a Release Candidate and is evaluated separately
  from the runtime decision.

## Decision

1. Production packages target Node.js 24 LTS.
2. All new production packages emit ECMAScript modules.
3. `package.json` declares `engines.node` as `>=24 <25` until the support policy
   deliberately adds another major line.
4. CI and exact-artifact tests run the latest available Node 24 patch.
5. Node 26 is a non-blocking forward-compatibility job until it reaches LTS and
   all native dependencies pass.
6. TypeScript compilation targets `ES2024` with Node's ESM module semantics.
7. Runtime code uses explicit `.js` relative imports in emitted-module paths.
8. CommonJS is permitted only inside a documented third-party or runtime-hook
   adapter that cannot consume ESM.

## Interface consequences

- `commons` and `commonsd` fail early with an actionable unsupported-Node
  message instead of relying only on npm's engine warning.
- `commons doctor --json` reports executable path, actual Node version, support
  status, and remediation.
- package, Docker, CI, and documentation must name the same supported range.
- no support claim is made for Node 20, Node 22, or Node 26 until their complete
  package and E2E matrices pass.

## Alternatives considered

### Node 26 Current

Rejected as the initial floor because production users should not need a
Current release and native dependency availability would be less conservative.

### Node 22 LTS

Rejected as the new floor because the rewrite starts on the newer supported
LTS line and would carry a shorter remaining support window. It can be added
later only if user-install evidence justifies the compatibility cost.

### Bun or Deno

Rejected because the npm CLI/Skill distribution, native SQLite compatibility,
existing Vite/Remotion apps, and Node process semantics are part of the product
surface. A second runtime would add compatibility work without removing a
required boundary.

## Verification

The workspace bootstrap must prove, using Node 24 rather than the shell default:

- clean dependency installation;
- strict TypeScript compilation;
- Vitest execution;
- `better-sqlite3` installation and transaction spike;
- CLI shebang execution from the packed npm artifact;
- Relay start, health, and graceful stop;
- macOS and Linux CI/container coverage.

## Rollback

Changing the Node floor before publication requires an ADR revision plus clean
package, native dependency, CLI, Relay, and container matrices. Published
versions keep their original engine contract.

