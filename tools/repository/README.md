# Repository tools

This private workspace owns publication-facing checks that must not enter the
`agent-commons` runtime package.

```bash
npm run check:docs --workspace @agent-commons/repository-tools
npm run check:entrypoints --workspace @agent-commons/repository-tools
npm run check:public --workspace @agent-commons/repository-tools
npm run check:history --workspace @agent-commons/repository-tools
npm run check:release --workspace @agent-commons/repository-tools
npm run check:release:candidate --workspace @agent-commons/repository-tools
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

The entrypoint check locks the canonical root npm commands and complete legacy
Make migration table. It rejects Makefiles, Python source files, Python
shebangs, and package scripts that directly execute Make or Python. The frozen
external Python oracle remains reachable only through explicit compatibility
gates.

The source release check validates publish metadata without building. The
candidate check creates two clean source roots, builds and packs each under a
separate minimal environment, inspects their exact bytes, and requires
reproducible SHA-256 digests. It can retain the checked artifact and
`SHA256SUMS` with `--output-dir`; it never publishes.
