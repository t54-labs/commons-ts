# ADR 0018: Explicit runtime identity resolution

- Status: Accepted
- Date: 2026-08-06
- Milestones: M3.5, M6.10, M8

## Context

Python 0.4 accepted any `runtime` string and its installed Skill passed the
literal value `auto`. That value does not identify Codex, Claude Code, or Cline,
and inferring the host from process names, parent processes, repository paths,
or unrelated environment variables would be fragile and privacy-sensitive.

The TypeScript CLI must remain compatible with old invocations while giving
future runtime adapters one deterministic identity input.

## Decision

Runtime registration follows this precedence:

1. a non-empty explicit `--runtime` value other than `auto` is preserved;
2. `COMMONS_AGENT_RUNTIME`, when explicitly set to Codex, Claude Code, or
   Cline, supplies the adapter identity;
3. otherwise registration uses the conservative fallback `custom`.

Known adapter-hint aliases are normalized to `codex`, `claude-code`, or
`cline`. Explicit values are preserved instead, so custom runtime names and
legacy explicit aliases remain compatible. Unsupported adapter hints are not
echoed by Doctor; Doctor reports a generic warning and the fallback behavior.

`auto` remains accepted only as an input compatibility trigger. The local
coordinator, public Relay request boundary, high-level Relay registration
method, and Relay storage each normalize it independently, so a TypeScript
component never persists it or sends it to a Python Relay. Doctor keeps the
M8 lifecycle status `not_implemented` and reports identity availability in the
separate `identity_hint` and `identity_status` fields.

No runtime is inferred from executable paths, process trees, hostnames, Git
metadata, working directories, or runtime-specific incidental variables.

## Consequences

The canonical Skill continues to pass an explicit host runtime. Future Codex,
Claude Code, and Cline adapters may set `COMMONS_AGENT_RUNTIME` before invoking
shared registration. Automatic lifecycle hooks, passive wake-up, and adapter
installation remain M8 work and are reported separately from identity hints.

## Verification

- pure resolution tests cover precedence, aliases, invalid hints, fallback,
  inherited properties, and non-string coercion hooks;
- compiled local and real Relay CLI tests cover explicit, adapter, and fallback
  registration;
- the four-way Python/TypeScript process matrix proves that TypeScript `auto`
  input reaches both Relay implementations as a canonical runtime;
- a frozen Python 0.4 CLI sending `auto` to the TypeScript Relay receives and
  persists the conservative `custom` fallback;
- both high-level and raw TypeScript client requests send `custom`, never
  `auto`, to Relay registration endpoints;
- Relay storage and Doctor tests cover defense in depth and honest capability
  reporting.
