# ADR 0032: Fail-closed runtime resource mapping

## Status

Accepted on 2026-08-09.

## Context

The runtime hook decides whether a native Agent tool is read-only, already
self-coordinating, protected by a Commons lease, or denied. That decision is
made before the host executes the tool. A permissive classification therefore
creates a coordination bypass even when the Relay, lease service, and runtime
state store are individually correct.

The review identified six unsafe classifications:

1. Taking only an executable basename let a path-qualified program such as
   `/tmp/git` inherit the policy for the allowlisted `git` command.
2. Treating unknown Commons commands and package scripts named `test`, `lint`,
   or `build` as read-only ignored that either command surface can execute
   arbitrary project or plugin code.
3. Lexical workspace containment did not detect symbolic links, dangling
   symbolic links, or hard-linked files that could make a workspace path write
   another filesystem object.
4. A read-oriented Git subcommand could still write through `--output` or
   execute another program through `--ext-diff`, `--textconv`, pager, or
   configuration options.
5. `rg --pre` and `rg --hostname-bin` could execute arbitrary programs while
   inheriting the generic read-only `rg` classification.
6. `commons doctor --fix` and address-prefixed `sed` write/execute expressions
   were accepted by prefix or incomplete expression matching.

## Decision

1. Classify shell executables only when the first word is a bare command name.
   A path-qualified executable is denied instead of inheriting a basename
   classification. Host permission and sandbox policy remain authoritative for
   executable identity and execution.
2. Maintain explicit Commons command allowlists:
   - observational commands are read-only;
   - commands that implement their own Commons coordination are delegated and
     never double-acquire a runtime lease;
   - `run`, operational wrappers, and `browser claim` remain delegated because
     they acquire or retain their own canonical resource;
   - every unknown Commons command is denied.
3. Treat package scripts as arbitrary code. `npm`, `pnpm`, `yarn`, and `npx`
   are read-only only for a small metadata/help allowlist. Run scripts through
   `commons run --resource ... -- <command>` so their possible shared effects
   have an explicit resource.
4. Resolve the enrolled workspace root and tool working directory physically.
   Both must exist, be directories, and resolve within the same workspace.
5. Walk every existing component of a write path with `lstat`. Reject symbolic
   links, including dangling links, and reject multiply linked regular files.
   Verify the nearest existing physical ancestor remains inside the enrolled
   workspace.
6. Permit a non-existing descendant only when its nearest existing ancestor is
   canonical and contained. This preserves normal creation of new nested files
   without accepting an unresolved workspace.
7. Keep path lease identities repository-relative and canonical after the
   physical containment checks pass.
8. Grant read-only Git status only after rejecting output, external diff,
   text-conversion, pager, and configuration execution options. Unknown or
   option-ambiguous Git commands remain denied.
9. Deny `rg` external preprocessors and hostname programs. Restrict `sed`
   inspection to numeric or end-of-file ranges whose only command is `p`;
   every other expression requires a structured edit or guarded wrapper.
10. Treat `commons doctor --fix` as a maintenance mutation over the enrolled
    workspace's canonical `commons-state` resource. Plain Doctor remains
    observational.

## Consequences

- Runtime hooks no longer mistake path-qualified impostors, arbitrary package
  scripts, option-enabled subprocesses, Doctor repair, or unknown Commons
  commands for read-only work.
- Writes through workspace symlinks, dangling links, and cross-workspace hard
  links fail before lease acquisition.
- Legitimate package scripts require an explicit guarded resource. This adds a
  small amount of ceremony but makes their coordination boundary reviewable.
- The mapping hook is a coordination boundary, not a filesystem sandbox. A
  different process can still race the host tool after preflight; native host
  permission and sandbox enforcement remain required.
- Mixed Python/TypeScript Relay compatibility is unaffected because this
  decision changes only local runtime classification.

## Evidence

`runtime-resource-mapping.test.ts` exercises path-qualified executable
impostors, unknown Commons commands, package scripts, delegated wrappers,
workspace escapes, symbolic links, dangling links, hard links, and canonical
new descendants. It also covers Git output/external-program options, ripgrep
preprocessors, address-prefixed sed writes/executes, strict range printing, and
the Doctor repair maintenance lease.

`runtime-side-effect-guard.test.ts` now uses a real temporary workspace, so its
ordered acquisition, renewal, recovery, conflict, rollback, and persistence
tests execute the physical path checks rather than relying on a fictional
workspace root.
