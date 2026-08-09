import Database from "better-sqlite3";
import {
  chmodSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {backupSqliteDatabase} from "../src/storage/index.js";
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
    createMarkerDatabase(source, "new-state");
    mkdirSync(destinationDirectory);
    createMarkerDatabase(destination, "previous-good-backup");
    chmodSync(destinationDirectory, 0o755);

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

      expect(readMarker(destination)).toBe("previous-good-backup");
      expect(statSync(destinationDirectory).mode & 0o777).toBe(0o755);
      expect(readdirSync(destinationDirectory)).toEqual(["commons.db"]);
    }

    await expect(backupSqliteDatabase(source, destination)).resolves.toEqual({
      source,
      destination,
      integrity_check: "ok",
    });
    expect(readMarker(destination)).toBe("new-state");
    expect(statSync(destination).mode & 0o777).toBe(0o600);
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
});
