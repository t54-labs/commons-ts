import {
  mkdtempSync,
  readdirSync,
  statSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {IdentityError} from "../src/core/index.js";
import {createCommonsPaths, createIdentityProfileStore} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-config-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(async () => {
  const {rm} = await import("node:fs/promises");
  await Promise.all(
    temporaryDirectories.splice(0).map((directory) => rm(directory, {force: true, recursive: true})),
  );
});

describe("Commons paths and human identity profile", () => {
  it("resolves all state paths from an isolated Commons home", () => {
    const root = makeTemporaryDirectory();
    const home = join(root, "commons-home");
    const relayDatabase = join(root, "relay-data", "team.db");
    const paths = createCommonsPaths({COMMONS_HOME: home, COMMONS_RELAY_DB: relayDatabase});

    expect(paths).toMatchObject({
      home,
      state: join(home, "state"),
      artifacts: join(home, "artifacts"),
      runtimeTests: join(home, "runtime-tests"),
      relay: join(home, "relay"),
      board: join(home, "board"),
      logs: join(home, "logs"),
      bin: join(home, "bin"),
      config: join(home, "config.toml"),
      localDatabase: join(home, "state", "commons.db"),
      relayDatabase,
      remoteSubscriptionDatabase: join(home, "state", "remote-subscriptions.db"),
      runtimeHookDatabase: join(home, "state", "runtime-hooks.db"),
      runtimeWakeDatabase: join(home, "state", "runtime-wakes.db"),
      remotes: join(home, "remotes.json"),
      user: join(home, "user.json"),
      daemonPid: join(home, "commonsd.pid"),
      daemonToken: join(home, "commonsd.token"),
    });
  });

  it("reports an unconfigured profile without creating state", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createIdentityProfileStore({paths, environment: {}});

    expect(store.load()).toEqual({
      configured: false,
      name: null,
      slug: null,
      source: null,
      config: paths.user,
    });
    expect(() => statSync(paths.home)).toThrow();
  });

  it("uses an explicitly configured environment name without touching disk", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createIdentityProfileStore({
      paths,
      environment: {COMMONS_USER_NAME: "  Straße  "},
    });

    expect(store.load()).toEqual({
      configured: true,
      name: "Straße",
      slug: "strasse",
      source: "environment",
    });
    expect(() => statSync(paths.home)).toThrow();
  });

  it("atomically saves a private profile and loads it again", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createIdentityProfileStore({paths, environment: {}, processId: 4242});

    expect(store.save("  Sergio   Chan ")).toEqual({
      configured: true,
      name: "Sergio Chan",
      slug: "sergio-chan",
      source: "config",
      ok: true,
      config: paths.user,
    });
    expect(store.load()).toEqual({
      configured: true,
      name: "Sergio Chan",
      slug: "sergio-chan",
      source: "config",
      config: paths.user,
    });
    expect(statSync(paths.home).mode & 0o777).toBe(0o700);
    expect(statSync(paths.user).mode & 0o777).toBe(0o600);
    expect(readdirSync(paths.home).filter((name) => name.includes(".tmp"))).toEqual([]);
  });

  it("returns stable errors for invalid and missing profiles", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createIdentityProfileStore({paths, environment: {}});

    expect(() => store.require()).toThrowError(
      expect.objectContaining({
        code: "user_name_required",
        source: "commons-cli",
        details: {config: paths.user},
      }),
    );

    store.ensureBaseDirectories();
    writeFileSync(paths.user, "not json", {encoding: "utf8", mode: 0o600});
    try {
      store.load();
      throw new Error("expected invalid config error");
    } catch (error: unknown) {
      expect(error).toBeInstanceOf(IdentityError);
      expect(error).toMatchObject({
        code: "invalid_user_config",
        source: "commons-cli",
        remediation: 'Run: commons user set --name "<name>".',
      });
    }

    writeFileSync(paths.user, "", {encoding: "utf8", mode: 0o600});
    truncateSync(paths.user, 64 * 1_024 + 1);
    expect(() => store.load()).toThrowError(
      expect.objectContaining({code: "invalid_user_config"}),
    );
  });
});
