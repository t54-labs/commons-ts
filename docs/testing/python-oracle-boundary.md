# Frozen Python oracle boundary

## Purpose

The TypeScript implementation retains one external test dependency: a frozen
Commons 0.4 compatibility oracle. It is used only to prove mixed-client,
mixed-Relay, database, CLI, daemon, package-upgrade, and demo behavior for the
declared compatibility line.

Python is not used to build, package, serve, deploy, generate assets, run the
Console, render the video, or execute production TypeScript Commons. The oracle
archive is not included in the npm package or future container images.

## Canonical bootstrap

The private TypeScript repository tool owns archive verification, virtual
environment creation, installation, version inspection, installed-source
digest verification, failure cleanup, and optional GitHub environment output:

```bash
npm run install:python-oracle --workspace @agent-commons/repository-tools -- \
  --python /path/to/python3.11 \
  --target /outside/repository/commons-python-oracle \
  --json
```

The bootstrap requires Python 3.11 explicitly. It does not search for an
interpreter, reuse an existing target, write inside the repository, or accept a
different archive/package/version. The fixed evidence is:

| Property | Expected value |
| --- | --- |
| Product version | `0.4.0` |
| Product commit | `88fafd0063ecfb66eb8230ffeafa5cbefa2df353` |
| Archive SHA-256 | `3efdc3261b3e862ba1774f13202cd77aa63eb0cad65576fbda5e54c4ac5d8ae2` |
| Installed Python files | `16` |
| Installed package SHA-256 | `528bec3f7a108d8c32677e2b2dacdb8c970ac919b687a0d81758037dc142b9cd` |

The package digest is calculated in TypeScript over codepoint-sorted relative
`.py` paths and exact bytes, with NUL separators matching the frozen capture.

## CI boundary

Only `.github/workflows/m7-compatibility.yml` provisions Python. The workflow
uses the pinned `actions/setup-python` action, then invokes the TypeScript
bootstrap. No workflow, Dockerfile, Shell script, or npm script directly runs
Python, pip, or Make. `npm run check:entrypoints` enforces that boundary.

The bootstrap writes `COMMONS_PYTHON_CLI`, `COMMONS_PYTHON_BIN`, and
`COMMONS_PYTHON_SOURCE` only when an explicit GitHub environment file is
supplied. Compatibility processes require those paths and never fall back to
an ambient interpreter or source checkout.

## Proof boundary

This proves that compatibility tests execute the expected historical product,
not a PyPI rebuild, moving branch, or system package. It does not make Python a
supported TypeScript runtime or publish a Python artifact. The oracle remains
isolated test infrastructure for as long as this TypeScript release line
declares Commons 0.4 interoperability. Changing that support boundary requires
a compatibility ADR and does not imply migration or retirement of the Python
product.
