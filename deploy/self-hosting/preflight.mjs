#!/usr/bin/env node

import {constants} from "node:fs";
import {getuid} from "node:process";
import {lstat, open} from "node:fs/promises";
import {isAbsolute, join} from "node:path";

const REQUIRED_CONFIGURATION = [
  "COMMONS_BUILD_CONTEXT",
  "COMMONS_RELAY_IMAGE",
  "COMMONS_CONSOLE_IMAGE",
  "COMMONS_RELAY_TOKEN_FILE",
  "COMMONS_CONSOLE_TOKEN_FILE",
  "COMMONS_CONSOLE_PORT",
  "COMMONS_CONSOLE_PUBLIC_ORIGIN",
  "COMMONS_WORKSPACE_ID",
  "COMMONS_WORKSPACE_NAME",
  "COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS",
];

const REQUIRED_CONTEXT_FILES = [
  "artifact-manifest.json",
  "agent-commons.tgz",
  "relay.Dockerfile",
  "console.Dockerfile",
  "console-dist/index.html",
];

function fail(message) {
  throw new Error(message);
}

function sameFileIdentity(left, right) {
  return left.dev === right.dev && left.ino === right.ino;
}

function requireAbsolutePath(value, label) {
  if (!isAbsolute(value)) fail(`${label} must be an absolute path`);
  return value;
}

async function readPrivateRegularFile(path, label, maximumBytes) {
  requireAbsolutePath(path, label);
  const before = await lstat(path);
  if (before.isSymbolicLink() || !before.isFile()) {
    fail(`${label} must identify a regular file, not a symlink or special file`);
  }
  if ((before.mode & 0o777) !== 0o600) {
    fail(`${label} must have mode 0600`);
  }
  if (typeof getuid === "function" && before.uid !== getuid()) {
    fail(`${label} must be owned by the current user`);
  }
  if (before.size > maximumBytes) fail(`${label} is unexpectedly large`);

  const noFollow = constants.O_NOFOLLOW ?? 0;
  const handle = await open(path, constants.O_RDONLY | noFollow);
  try {
    const opened = await handle.stat();
    if (!opened.isFile() || !sameFileIdentity(before, opened)) {
      fail(`${label} changed identity while it was being opened`);
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    if (!sameFileIdentity(opened, after) || opened.size !== after.size) {
      fail(`${label} changed while it was being read`);
    }
    return {bytes, identity: {dev: opened.dev, ino: opened.ino}};
  } finally {
    await handle.close();
  }
}

function decodeUtf8(bytes, label) {
  try {
    return new TextDecoder("utf-8", {fatal: true}).decode(bytes);
  } catch {
    fail(`${label} must contain valid UTF-8 text`);
  }
}

function parseEnvironment(bytes) {
  const contents = decodeUtf8(bytes, "self-hosting environment file");
  const configuration = new Map();
  for (const [index, line] of contents.replace(/^\uFEFF/u, "").split(/\r?\n/u).entries()) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/u.exec(line);
    if (!match) fail(`invalid environment entry on line ${index + 1}`);
    const [, name, rawValue] = match;
    if (configuration.has(name)) fail(`duplicate environment entry: ${name}`);
    const value = rawValue.trim();
    if (value.startsWith("'") || value.startsWith('"')) {
      fail(`quoted environment values are not supported: ${name}`);
    }
    configuration.set(name, value);
  }
  for (const name of REQUIRED_CONFIGURATION) {
    if (!configuration.get(name)) fail(`missing required self-hosting configuration: ${name}`);
  }
  for (const forbidden of ["COMMONS_RELAY_TOKEN", "COMMONS_CONSOLE_TOKEN"]) {
    if (configuration.has(forbidden)) {
      fail(`${forbidden} must not be stored in the environment file`);
    }
  }
  return configuration;
}

function requireInteger(configuration, name, minimum, maximum) {
  const raw = configuration.get(name);
  if (!/^\d+$/u.test(raw)) fail(`${name} must be an integer`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    fail(`${name} must be between ${minimum} and ${maximum}`);
  }
}

function validateScalarConfiguration(configuration) {
  for (const name of ["COMMONS_RELAY_IMAGE", "COMMONS_CONSOLE_IMAGE"]) {
    if (/\s/u.test(configuration.get(name))) fail(`${name} must be one image reference`);
  }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(configuration.get("COMMONS_WORKSPACE_ID"))) {
    fail("COMMONS_WORKSPACE_ID must be a stable identifier of at most 128 characters");
  }
  const workspaceName = configuration.get("COMMONS_WORKSPACE_NAME");
  if (workspaceName.length > 200) fail("COMMONS_WORKSPACE_NAME must not exceed 200 characters");
  const publicOrigin = new URL(configuration.get("COMMONS_CONSOLE_PUBLIC_ORIGIN"));
  if (
    (publicOrigin.protocol !== "http:" && publicOrigin.protocol !== "https:")
    || publicOrigin.username
    || publicOrigin.password
    || publicOrigin.pathname !== "/"
    || publicOrigin.search
    || publicOrigin.hash
  ) {
    fail("COMMONS_CONSOLE_PUBLIC_ORIGIN must be an HTTP(S) origin without credentials or a path");
  }
  requireInteger(configuration, "COMMONS_CONSOLE_PORT", 1, 65_535);
  requireInteger(configuration, "COMMONS_RELAY_BACKUP_MAX_AGE_SECONDS", 1, 31_536_000);
}

async function validateBuildContext(path) {
  requireAbsolutePath(path, "COMMONS_BUILD_CONTEXT");
  const metadata = await lstat(path);
  if (metadata.isSymbolicLink() || !metadata.isDirectory()) {
    fail("COMMONS_BUILD_CONTEXT must identify the prepared context directory directly");
  }
  for (const relativePath of REQUIRED_CONTEXT_FILES) {
    const candidate = join(path, relativePath);
    const candidateMetadata = await lstat(candidate);
    if (candidateMetadata.isSymbolicLink() || !candidateMetadata.isFile()) {
      fail(`prepared context path must be a regular file: ${relativePath}`);
    }
  }
}

function normalizedToken(bytes, label) {
  const value = decodeUtf8(bytes, label).trim();
  if (!value) fail(`${label} must not be empty`);
  if (value.includes("\0")) fail(`${label} must not contain NUL bytes`);
  return value;
}

function parseArguments(argv) {
  if (argv.length !== 2 || argv[0] !== "--env-file") {
    fail("usage: node deploy/self-hosting/preflight.mjs --env-file /absolute/path/to/commons-self-hosting.env");
  }
  return requireAbsolutePath(argv[1], "--env-file");
}

async function main() {
  const environmentFile = parseArguments(process.argv.slice(2));
  const environment = await readPrivateRegularFile(
    environmentFile,
    "self-hosting environment file",
    64 * 1024,
  );
  const configuration = parseEnvironment(environment.bytes);
  validateScalarConfiguration(configuration);
  await validateBuildContext(configuration.get("COMMONS_BUILD_CONTEXT"));

  const relayPath = requireAbsolutePath(
    configuration.get("COMMONS_RELAY_TOKEN_FILE"),
    "COMMONS_RELAY_TOKEN_FILE",
  );
  const consolePath = requireAbsolutePath(
    configuration.get("COMMONS_CONSOLE_TOKEN_FILE"),
    "COMMONS_CONSOLE_TOKEN_FILE",
  );
  if (relayPath === consolePath) fail("Relay and Console token paths must differ");

  const relay = await readPrivateRegularFile(relayPath, "Relay token file", 4 * 1024);
  const consoleToken = await readPrivateRegularFile(consolePath, "Console token file", 4 * 1024);
  if (sameFileIdentity(relay.identity, consoleToken.identity)) {
    fail("Relay and Console token files must have distinct file identities");
  }
  const relayValue = normalizedToken(relay.bytes, "Relay token file");
  const consoleValue = normalizedToken(consoleToken.bytes, "Console token file");
  if (relayValue === consoleValue) fail("Relay and Console token values must differ");

  process.stdout.write(`${JSON.stringify({
    ok: true,
    build_context: configuration.get("COMMONS_BUILD_CONTEXT"),
    environment_file: environmentFile,
  })}\n`);
}

main().catch((error) => {
  process.stderr.write(`self-hosting preflight failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
});
