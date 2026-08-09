# Repository tools

This private workspace owns publication-facing checks that must not enter the
`agent-commons` runtime package.

```bash
npm run check:docs --workspace @agent-commons/repository-tools
npm run check:public --workspace @agent-commons/repository-tools
npm run check:history --workspace @agent-commons/repository-tools
```

The documentation check parses CommonMark and embedded HTML resources, then
validates repository containment and private absolute paths. The public-tree
checks inspect tracked plus unignored worktree files, every reachable Git blob,
commit and annotated-tag messages, and ref names. History mode requires a
configured remote, rejects shallow, single-branch, missing-object, and no-tags
checkouts, and compares every advertised remote branch and tag to its local
object before reporting success. Findings never print matched credential
values. Intentional synthetic vectors require a rule- and digest-bound entry in
`privacy-allowlist.json`; path-wide content exclusions are not supported.
