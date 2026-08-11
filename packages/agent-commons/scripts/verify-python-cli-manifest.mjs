import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {createHash} from "node:crypto";
import {readFileSync, realpathSync} from "node:fs";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {resolveCandidateRuntimeEnvironment} from "../../../scripts/m7-evidence.mjs";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const typescriptRuntime = resolveCandidateRuntimeEnvironment(process.env, packageRoot);
const sourceValue = process.env.COMMONS_PYTHON_SOURCE;
if (!sourceValue) {
  process.stderr.write(
    "COMMONS_PYTHON_SOURCE must point to an exact agent-commons 0.4.0 source tree\n",
  );
  process.exit(2);
}
const source = realpathSync(sourceValue);
const python = process.env.COMMONS_PYTHON_BIN;
if (!python) {
  process.stderr.write(
    "COMMONS_PYTHON_BIN must point to the frozen agent-commons 0.4.0 interpreter\n",
  );
  process.exit(2);
}
const capture = String.raw`
import argparse
import json
from commons import __version__
from commons.cli import build_parser

def normalize(value):
    if value is argparse.SUPPRESS:
        return "<SUPPRESS>"
    if value is argparse.REMAINDER:
        return "REMAINDER"
    if isinstance(value, (str, int, float, bool)) or value is None:
        return value
    if isinstance(value, (list, tuple)):
        return [normalize(item) for item in value]
    return repr(value)

rows = []
def walk(parser, path=(), inherited=()):
    local = []
    subparsers = None
    for action in parser._actions:
        if isinstance(action, argparse._HelpAction):
            continue
        if isinstance(action, argparse._SubParsersAction):
            subparsers = action
            continue
        local.append({
            "dest": action.dest,
            "flags": list(action.option_strings),
            "kind": action.__class__.__name__.removeprefix("_").removesuffix("Action").lower(),
            "required": bool(getattr(action, "required", False)),
            "nargs": normalize(action.nargs),
            "default": normalize(action.default),
            "choices": normalize(list(action.choices) if action.choices is not None else None),
            "type": getattr(action.type, "__name__", None),
        })
    arguments = (*inherited, *local)
    if subparsers is None:
        rows.append({
            "path": list(path),
            "aliases": [],
            "arguments": list(arguments),
            "parserDefaults": {key: normalize(value) for key, value in parser._defaults.items()},
        })
        return
    groups = {}
    for name, child in subparsers.choices.items():
        groups.setdefault(id(child), {"parser": child, "names": []})["names"].append(name)
    for group in groups.values():
        child = group["parser"]
        names = group["names"]
        canonical = child.prog.split()[-1]
        if canonical not in names:
            canonical = names[0]
        start = len(rows)
        walk(child, (*path, canonical), arguments)
        aliases = [name for name in names if name != canonical]
        if aliases:
            for row in rows[start:]:
                if len(row["path"]) == len(path) + 1:
                    row["aliases"] = aliases

walk(build_parser())
print(json.dumps({"version": __version__, "rows": rows}, sort_keys=True))
`;

const result = spawnSync(python, ["-c", capture], {
  cwd: source,
  encoding: "utf8",
  env: {
    ...process.env,
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONPATH: source,
  },
  maxBuffer: 16 * 1024 * 1024,
});
assert.equal(
  result.status,
  0,
  `Python command-manifest capture failed\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
);
assert.equal(result.stderr, "");
const observed = JSON.parse(result.stdout);
const expected = JSON.parse(
  readFileSync(typescriptRuntime.commandManifest, "utf8"),
);
if (typescriptRuntime.candidate) {
  const typescriptPackage = JSON.parse(
    readFileSync(resolve(typescriptRuntime.packageRoot, "package.json"), "utf8"),
  );
  const typescriptVersion = spawnSync(
    process.execPath,
    [typescriptRuntime.typescriptCli, "version", "--json"],
    {cwd: source, encoding: "utf8", env: process.env, maxBuffer: 1024 * 1024, timeout: 30_000},
  );
  assert.equal(typescriptVersion.status, 0, typescriptVersion.stderr);
  assert.deepEqual(JSON.parse(typescriptVersion.stdout), {version: typescriptPackage.version});
}
const observedCliHash = createHash("sha256")
  .update(readFileSync(resolve(source, "commons", "cli.py")))
  .digest("hex");
assert.equal(observed.version, "0.4.0");
assert.equal(observedCliHash, expected.source.cliSha256);
assert.deepEqual(observed.rows, expected.rows);
process.stdout.write(
  `${JSON.stringify({
    ok: true,
    version: observed.version,
    source_commit: expected.source.commit,
    rows: observed.rows.length,
  })}\n`,
);
