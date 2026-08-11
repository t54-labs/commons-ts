# Repository tools

This private workspace owns publication-facing checks that must not enter the
`agent-commons` runtime package.

```bash
npm run check:architecture --workspace @agent-commons/repository-tools
npm run check:maintainability --workspace @agent-commons/repository-tools
npm run check:docs --workspace @agent-commons/repository-tools
npm run check:entrypoints --workspace @agent-commons/repository-tools
npm run check:public --workspace @agent-commons/repository-tools
npm run check:history --workspace @agent-commons/repository-tools
npm run check:parity --workspace @agent-commons/repository-tools
npm run check:release --workspace @agent-commons/repository-tools
npm run check:release:candidate --workspace @agent-commons/repository-tools
npm run install:python-oracle --workspace @agent-commons/repository-tools -- --help
```

The architecture check builds a deterministic graph from runtime imports,
re-exports, dynamic imports, and CommonJS `require` calls in workspace `src`
directories. Type-only edges are excluded. The check rejects runtime cycles,
package production dependencies on apps, examples, or package testing
infrastructure, app or example dependencies on repository and deployment
internals, unresolved internal modules, and relative imports outside the
repository. Query strings and fragments are ignored when resolving an internal
module's source identity. Findings include the complete import chain and source
lines needed to repair the dependency.

The maintainability check is a review ratchet, not a universal style score. New
production files above 600 lines, tests above 800 lines, and unusually long or
branch-heavy functions require decomposition or an explicit reviewed baseline.
Production functions may contain at most 200 physical lines and have complexity
at most 25; test functions use a 400-line limit and the same complexity limit. Inclusive
measurement prevents callback-heavy outer functions from hiding their total
reading cost; every nested function is also measured independently. Reviewed
function debt is bound to a qualified declaration, method, binding, or callback
identity rather than only to the largest value in a file. Existing exceptions
are exact snapshots: growth, transfer, removal, or improvement requires a
baseline update, so a reduction cannot silently regress. The checker scans all
Git-listed code, configuration, scripts, CSS, and tests with supported file
extensions while rejecting generated paths and symlinked source components.
Print the proposed deterministic baseline to stdout with `npm run check:maintainability
--workspace @agent-commons/repository-tools -- --print-baseline`; the checker
never edits it.

The documentation check parses CommonMark and embedded HTML resources, then
validates repository containment and private absolute paths. The public-tree
checks inspect tracked plus unignored worktree files, every reachable Git blob,
commit and annotated-tag messages, and ref names. History mode requires a
configured remote, rejects shallow, single-branch, missing-object, and no-tags
checkouts, and compares every advertised remote branch and tag to its local
object before reporting success. Findings never print matched credential
values. Intentional synthetic vectors require a rule- and digest-bound entry in
`privacy-allowlist.json`; path-wide content exclusions are not supported.

The entrypoint check locks the canonical root npm commands and complete legacy
Make migration table. It rejects Makefiles, Python source files, Python
shebangs, and package scripts, workflows, Shell files, or Dockerfiles that
directly execute Make, Python, or pip. The frozen external Python oracle remains
reachable only through the explicit TypeScript bootstrap and compatibility
gates.

The oracle bootstrap verifies the frozen archive before creating an isolated
Python 3.11 environment outside the repository. It validates the installed CLI
version and package bytes in TypeScript, removes partial state on failure, and
can append only the three verified oracle paths to a GitHub environment file.

The parity check binds the complete fixed set of 41 Python core tests and two
release tests to current TypeScript AST evidence. It rejects count or digest
drift, stale Vitest titles, missing exact-package markers, unsafe evidence
paths, and unexplained consolidation.

The source release check validates publish metadata without building. The
candidate check creates two clean source roots, builds and packs each under a
separate minimal environment, inspects their exact bytes, and requires
reproducible SHA-256 digests. It can retain the checked artifact and
`SHA256SUMS` with `--output-dir`; it never publishes.
