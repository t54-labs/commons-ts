import Database from "better-sqlite3";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {openRelayStore, resolveSqliteBackupGeneration, restoreSqliteBackup} from "../src/storage/index.js";
import {openSqliteMaintenanceLock} from "../src/storage/sqlite-maintenance-lock.js";

const packageRoot = resolve(fileURLToPath(new URL("..", import.meta.url)));
const repositoryRoot = resolve(packageRoot, "../..");
const maintenanceScript = resolve(
  repositoryRoot,
  "deploy/container/sqlite-maintenance.mjs",
);
const temporaryDirectories: string[] = [];

function temporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-maintenance-backup-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function maintenanceEnvironment(values: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const name of ["HOME", "LANG", "LC_ALL", "PATH", "TMPDIR", "TZ"]) {
    const value = process.env[name];
    if (value !== undefined) environment[name] = value;
  }
  return {...environment, ...values};
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("self-hosted SQLite maintenance", () => {
  it("records a current operational status after an online Relay backup", () => {
    const home = temporaryDirectory();
    const databasePath = join(home, "relay", "relay.db");
    const manifestPath = join(home, "backups", "relay.db");
    const paths = createCommonsPaths({
      COMMONS_HOME: home,
      COMMONS_RELAY_DB: databasePath,
    });
    const liveStore = openRelayStore({paths, databasePath});
    try {
      expect(liveStore.operationalStatus().backup).toEqual({
        state: "missing",
        last_success_at: null,
        age_seconds: null,
        max_age_seconds: 86_400,
      });

      const startedAt = Date.now();
      const backup = spawnSync(process.execPath, [maintenanceScript, "backup"], {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: maintenanceEnvironment({
          COMMONS_BACKUP_MANIFEST: manifestPath,
          COMMONS_HOME: home,
          COMMONS_PACKAGE_ROOT: packageRoot,
          COMMONS_RELAY_DB: databasePath,
        }),
        maxBuffer: 4 * 1024 * 1024,
        timeout: 30_000,
      });
      const completedAt = Date.now();
      expect(backup.status, backup.stderr).toBe(0);

      const payload = JSON.parse(backup.stdout) as Record<string, unknown>;
      const status = liveStore.operationalStatus().backup;
      expect(status).toMatchObject({
        state: "current",
        last_success_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/u),
        age_seconds: expect.any(Number),
        max_age_seconds: 86_400,
      });
      expect(status.age_seconds).toBeGreaterThanOrEqual(0);
      expect(status.age_seconds).toBeLessThanOrEqual(2);
      expect(payload).toMatchObject({
        ok: true,
        operation: "backup",
        source: databasePath,
        destination: manifestPath,
        generation: expect.stringMatching(/\.sqlite3$/u),
        database_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
        integrity_check: "ok",
        backup_status: status,
      });

      const verifiedAt = Date.parse(status.last_success_at ?? "");
      expect(verifiedAt).toBeGreaterThanOrEqual(startedAt - 1_000);
      expect(verifiedAt).toBeLessThanOrEqual(completedAt + 1_000);

      const generation = resolveSqliteBackupGeneration(manifestPath);
      expect(payload["generation"]).toBe(generation.generation_path);
      const backupDatabase = new Database(generation.generation_path, {
        fileMustExist: true,
        readonly: true,
      });
      try {
        expect(
          backupDatabase
            .prepare("SELECT value FROM relay_meta WHERE key = 'last_verified_backup_at'")
            .pluck()
            .get(),
        ).toBe(status.last_success_at);
      } finally {
        backupDatabase.close();
      }
    } finally {
      liveStore.close();
    }
  });

  it("serializes Relay lifetime and restore through one crash-released mutex", async () => {
    const home = temporaryDirectory();
    const databasePath = join(home, "relay", "relay.db");
    const manifestPath = join(home, "backups", "relay.db");
    const paths = createCommonsPaths({
      COMMONS_HOME: home,
      COMMONS_RELAY_DB: databasePath,
    });
    const liveStore = openRelayStore({paths, databasePath});
    await liveStore.backup(manifestPath);
    const blockedRestore = spawnSync(process.execPath, [maintenanceScript, "restore"], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: maintenanceEnvironment({
        COMMONS_BACKUP_MANIFEST: manifestPath,
        COMMONS_HOME: home,
        COMMONS_MAINTENANCE_LOCK_TIMEOUT_MS: "25",
        COMMONS_PACKAGE_ROOT: packageRoot,
        COMMONS_RELAY_DB: databasePath,
      }),
      maxBuffer: 4 * 1024 * 1024,
      timeout: 5_000,
    });
    expect(blockedRestore.status).toBe(1);
    expect(blockedRestore.stderr).toContain("maintenance is already in progress");
    const mutexPath = `${databasePath}.maintenance-mutex.db`;
    expect(statSync(mutexPath).mode & 0o777).toBe(0o600);
    liveStore.close();

    const restoreLock = openSqliteMaintenanceLock(databasePath, "exclusive", 25);
    try {
      expect(() =>
        openRelayStore({
          paths,
          databasePath,
          maintenanceLockTimeoutMilliseconds: 25,
        }),
      ).toThrow(expect.objectContaining({code: "sqlite_maintenance_busy"}));
    } finally {
      restoreLock.close();
    }

    await expect(
      restoreSqliteBackup(manifestPath, databasePath, {
        maintenanceLockTimeoutMilliseconds: 1_000,
      }),
    ).resolves.toMatchObject({
      destination: databasePath,
      integrity_check: "ok",
      source: manifestPath,
    });
    const reopened = openRelayStore({paths, databasePath});
    try {
      expect(reopened.integrityCheck()).toBe("ok");
    } finally {
      reopened.close();
    }
  });
});
