import {mkdirSync} from "node:fs";
import {dirname, isAbsolute, resolve} from "node:path";
import {pathToFileURL} from "node:url";

function usage(message) {
  if (message) process.stderr.write(`commons SQLite maintenance: ${message}\n`);
  process.stderr.write(
    "usage: node sqlite-maintenance.mjs <backup|restore> [--database PATH] [--manifest PATH]\n",
  );
  process.exitCode = 64;
}

function parseArguments(argv) {
  const operation = argv[0];
  if (operation !== "backup" && operation !== "restore") {
    usage("operation must be backup or restore");
    return null;
  }
  const options = {};
  for (let index = 1; index < argv.length; index += 2) {
    const name = argv[index];
    const value = argv[index + 1];
    if ((name !== "--database" && name !== "--manifest") || !value) {
      usage(`invalid option: ${name ?? ""}`);
      return null;
    }
    options[name.slice(2)] = value;
  }
  return {operation, options};
}

function absolutePath(value, label) {
  if (!isAbsolute(value)) throw new Error(`${label} must be absolute`);
  return resolve(value);
}

function positiveIntegerEnvironment(name, fallback) {
  const value = process.env[name];
  if (value === undefined || value === "") return fallback;
  if (!/^[1-9][0-9]*$/u.test(value)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed > 300_000) {
    throw new Error(`${name} must not exceed 300000`);
  }
  return parsed;
}

async function loadPackageApis() {
  const packageRoot = absolutePath(
    process.env.COMMONS_PACKAGE_ROOT ?? "/usr/local/lib/node_modules/agent-commons",
    "COMMONS_PACKAGE_ROOT",
  );
  const configUrl = pathToFileURL(resolve(packageRoot, "dist/config/index.js"));
  const storageUrl = pathToFileURL(resolve(packageRoot, "dist/storage/index.js"));
  const [config, storage] = await Promise.all([
    import(configUrl.href),
    import(storageUrl.href),
  ]);
  return {config, storage};
}

async function main() {
  const parsed = parseArguments(process.argv.slice(2));
  if (!parsed) return;

  const home = absolutePath(process.env.COMMONS_HOME ?? "/data", "COMMONS_HOME");
  const database = absolutePath(
    parsed.options.database
      ?? process.env.COMMONS_RELAY_DB
      ?? resolve(home, "relay", "relay.db"),
    "Relay database",
  );
  const manifest = absolutePath(
    parsed.options.manifest
      ?? process.env.COMMONS_BACKUP_MANIFEST
      ?? resolve(home, "backups", "relay.db"),
    "backup manifest",
  );
  mkdirSync(dirname(database), {recursive: true, mode: 0o700});
  mkdirSync(dirname(manifest), {recursive: true, mode: 0o700});
  const maintenanceLockTimeoutMilliseconds = positiveIntegerEnvironment(
    "COMMONS_MAINTENANCE_LOCK_TIMEOUT_MS",
    5_000,
  );

  const {config, storage} = await loadPackageApis();
  let result;
  if (parsed.operation === "backup") {
    const paths = config.createCommonsPaths({
      COMMONS_HOME: home,
      COMMONS_RELAY_DB: database,
    });
    const relayStore = storage.openRelayStore({
      paths,
      databasePath: database,
      maintenanceLockTimeoutMilliseconds,
    });
    try {
      const backup = await relayStore.backup(manifest);
      result = {
        ...backup,
        backup_status: relayStore.operationalStatus().backup,
      };
    } finally {
      relayStore.close();
    }
  } else {
    result = await storage.restoreSqliteBackup(manifest, database, {
      maintenanceLockTimeoutMilliseconds,
    });
  }
  process.stdout.write(`${JSON.stringify({ok: true, operation: parsed.operation, ...result})}\n`);
}

try {
  await main();
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`commons SQLite maintenance failed: ${message}\n`);
  process.exitCode = 1;
}
