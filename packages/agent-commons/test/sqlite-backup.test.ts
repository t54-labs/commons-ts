import Database from "better-sqlite3";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {
  backupSqliteDatabase,
  resolveSqliteBackupGeneration,
  restoreSqliteBackup,
} from "../src/storage/index.js";
import type {SqliteBackupFaultBoundary} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-sqlite-backup-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

function createMarkerDatabase(path: string, value: string): void {
  const database = new Database(path);
  database.exec("CREATE TABLE marker(value TEXT NOT NULL)");
  database.prepare("INSERT INTO marker(value) VALUES(?)").run(value);
  database.close();
}

function readMarker(path: string): string {
  const database = new Database(path, {readonly: true, fileMustExist: true});
  try {
    expect(database.pragma("integrity_check", {simple: true})).toBe("ok");
    return String(database.prepare("SELECT value FROM marker").pluck().get());
  } finally {
    database.close();
  }
}

function readBackupMarker(manifestPath: string): string {
  return readMarker(resolveSqliteBackupGeneration(manifestPath).generation_path);
}

function updateMarker(path: string, value: string): void {
  const database = new Database(path);
  database.prepare("UPDATE marker SET value = ?").run(value);
  database.close();
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("atomic SQLite backups", () => {
  it("preserves the previous backup until a verified replacement is published", async () => {
    const root = makeTemporaryDirectory();
    const source = join(root, "source.db");
    const destinationDirectory = join(root, "existing-backups");
    const destination = join(destinationDirectory, "commons.db");
    createMarkerDatabase(source, "previous-good-backup");
    mkdirSync(destinationDirectory);
    chmodSync(destinationDirectory, 0o755);
    await backupSqliteDatabase(source, destination);
    const previousGeneration = resolveSqliteBackupGeneration(destination).generation_path;
    updateMarker(source, "new-state");

    const faultBoundaries: SqliteBackupFaultBoundary[] = [
      "after-copy",
      "after-prepare",
      "before-publish",
    ];
    for (const faultBoundary of faultBoundaries) {
      await expect(
        backupSqliteDatabase(source, destination, {
          faultInjector: (boundary) => {
            if (boundary === faultBoundary) throw new Error(`injected-${faultBoundary}`);
          },
        }),
      ).rejects.toThrow(`injected-${faultBoundary}`);

      expect(readBackupMarker(destination)).toBe("previous-good-backup");
      expect(resolveSqliteBackupGeneration(destination).generation_path).toBe(previousGeneration);
      expect(statSync(destinationDirectory).mode & 0o777).toBe(0o700);
      expect(readdirSync(`${destination}.generations`)).toEqual([
        previousGeneration.split("/").at(-1),
      ]);
    }

    await expect(backupSqliteDatabase(source, destination)).resolves.toMatchObject({
      source,
      destination,
      generation: expect.stringMatching(/\.sqlite3$/u),
      database_sha256: expect.stringMatching(/^[0-9a-f]{64}$/u),
      size_bytes: expect.any(Number),
      integrity_check: "ok",
    });
    expect(readBackupMarker(destination)).toBe("new-state");
    expect(statSync(destination).mode & 0o777).toBe(0o600);
    expect(readdirSync(`${destination}.generations`)).toHaveLength(2);
  });

  it("rejects identical and hard-linked source destinations without mutation", async () => {
    const root = makeTemporaryDirectory();
    const source = join(root, "source.db");
    const linkedDestination = join(root, "linked.db");
    createMarkerDatabase(source, "source-state");

    await expect(backupSqliteDatabase(source, source)).rejects.toMatchObject({
      code: "backup_destination_conflict",
    });
    linkSync(source, linkedDestination);
    await expect(backupSqliteDatabase(source, linkedDestination)).rejects.toMatchObject({
      code: "backup_destination_conflict",
    });
    expect(readMarker(source)).toBe("source-state");
  });

  it.runIf(process.platform !== "win32")(
    "rejects symbolic destination files and directories without touching their targets",
    async () => {
      const root = makeTemporaryDirectory();
      const source = join(root, "source.db");
      const victim = join(root, "victim.db");
      const destinationDirectory = join(root, "backups");
      const destination = join(destinationDirectory, "commons.db");
      createMarkerDatabase(source, "source-state");
      createMarkerDatabase(victim, "victim-state");
      mkdirSync(destinationDirectory, {mode: 0o700});
      symlinkSync(victim, destination);

      await expect(backupSqliteDatabase(source, destination)).rejects.toMatchObject({
        code: "unsafe_backup_destination",
      });
      expect(readMarker(victim)).toBe("victim-state");

      const realDirectory = join(root, "real-backups");
      const linkedDirectory = join(root, "linked-backups");
      mkdirSync(realDirectory, {mode: 0o700});
      symlinkSync(realDirectory, linkedDirectory);
      await expect(
        backupSqliteDatabase(source, join(linkedDirectory, "commons.db")),
      ).rejects.toMatchObject({code: "unsafe_backup_destination"});
      expect(readdirSync(realDirectory)).toEqual([]);
    },
  );

  it.runIf(process.platform !== "win32")(
    "fails closed when the destination parent is replaced before publication",
    async () => {
      const root = makeTemporaryDirectory();
      const source = join(root, "source.db");
      const destinationDirectory = join(root, "backups");
      const movedDirectory = join(root, "backups-original");
      const destination = join(destinationDirectory, "commons.db");
      createMarkerDatabase(source, "source-state");
      mkdirSync(destinationDirectory, {mode: 0o700});
      const previousSource = join(root, "previous.db");
      createMarkerDatabase(previousSource, "previous-good-backup");
      await backupSqliteDatabase(previousSource, destination);

      await expect(
        backupSqliteDatabase(source, destination, {
          faultInjector: (boundary) => {
            if (boundary !== "before-publish") return;
            renameSync(destinationDirectory, movedDirectory);
            mkdirSync(destinationDirectory, {mode: 0o700});
            createMarkerDatabase(destination, "replacement-directory-state");
          },
        }),
      ).rejects.toMatchObject({code: "unsafe_backup_destination"});

      expect(readBackupMarker(join(movedDirectory, "commons.db"))).toBe("previous-good-backup");
      expect(readMarker(destination)).toBe("replacement-directory-state");
    },
  );

  it("keeps open stale WAL generations isolated from a newly published backup", async () => {
    const root = makeTemporaryDirectory();
    const source = join(root, "source.db");
    const manifest = join(root, "backups", "commons.backup");
    createMarkerDatabase(source, "stale-generation");
    await backupSqliteDatabase(source, manifest);
    const staleGeneration = resolveSqliteBackupGeneration(manifest).generation_path;
    updateMarker(source, "fresh-generation");
    await backupSqliteDatabase(source, manifest);

    const staleWriter = new Database(staleGeneration);
    staleWriter.pragma("journal_mode = WAL");
    staleWriter.pragma("wal_autocheckpoint = 0");
    staleWriter.prepare("UPDATE marker SET value = 'stale-wal'").run();
    expect(readBackupMarker(manifest)).toBe("fresh-generation");
    staleWriter.close();
    expect(readBackupMarker(manifest)).toBe("fresh-generation");
  });

  it.runIf(process.platform !== "win32")(
    "rejects linked or mutated generations instead of trusting the manifest",
    async () => {
      const root = makeTemporaryDirectory();
      const source = join(root, "source.db");
      const manifest = join(root, "backups", "commons.backup");
      createMarkerDatabase(source, "verified-state");
      await backupSqliteDatabase(source, manifest);
      const generation = resolveSqliteBackupGeneration(manifest).generation_path;
      const linked = `${generation}.linked`;
      linkSync(generation, linked);
      expect(() => resolveSqliteBackupGeneration(manifest)).toThrowError(
        expect.objectContaining({code: "unsafe_backup_destination"}),
      );
      rmSync(linked);

      updateMarker(generation, "mutated-state");
      expect(() => resolveSqliteBackupGeneration(manifest)).toThrowError(
        expect.objectContaining({code: "backup_generation_mismatch"}),
      );
      await expect(backupSqliteDatabase(source, manifest)).rejects.toMatchObject({
        code: "backup_generation_mismatch",
      });
    },
  );

  it("restores a verified generation atomically and refuses live sidecars", async () => {
    const root = makeTemporaryDirectory();
    const source = join(root, "source.db");
    const manifest = join(root, "backups", "commons.backup");
    const destination = join(root, "restore", "commons.db");
    createMarkerDatabase(source, "restored-state");
    await backupSqliteDatabase(source, manifest);
    mkdirSync(join(root, "restore"), {mode: 0o700});
    createMarkerDatabase(destination, "previous-state");

    for (const faultBoundary of [
      "after-copy",
      "after-prepare",
      "before-publish",
    ] as const) {
      await expect(
        restoreSqliteBackup(manifest, destination, {
          faultInjector: (boundary) => {
            if (boundary === faultBoundary) throw new Error(`injected-${faultBoundary}`);
          },
        }),
      ).rejects.toThrow(`injected-${faultBoundary}`);
      expect(readMarker(destination)).toBe("previous-state");
    }

    await expect(restoreSqliteBackup(manifest, destination)).resolves.toMatchObject({
      source: manifest,
      generation: resolveSqliteBackupGeneration(manifest).generation_path,
      destination,
      integrity_check: "ok",
    });
    expect(readMarker(destination)).toBe("restored-state");

    const live = new Database(destination);
    live.pragma("journal_mode = WAL");
    live.prepare("UPDATE marker SET value = 'live-state'").run();
    expect(existsSync(`${destination}-wal`)).toBe(true);
    await expect(restoreSqliteBackup(manifest, destination)).rejects.toMatchObject({
      code: "restore_destination_not_quiescent",
    });
    expect(String(live.prepare("SELECT value FROM marker").pluck().get())).toBe("live-state");
    live.close();
  });
});
