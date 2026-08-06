import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths, createRemoteConfigStore} from "../src/config/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), "commons-remote-config-test-"));
  temporaryDirectories.push(directory);
  return directory;
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("remote configuration", () => {
  it("loads an empty configuration without creating Commons state", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createRemoteConfigStore({paths, environment: {}});

    expect(store.load()).toEqual({remotes: {}});
    expect(existsSync(paths.home)).toBe(false);
  });

  it("persists a remote without storing its secret", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createRemoteConfigStore({paths, environment: {TEAM_RELAY_TOKEN: "secret"}});

    expect(
      store.add({
        name: "team",
        url: "https://commons.example.test/",
        tokenEnv: "TEAM_RELAY_TOKEN",
        project: "platform-api",
      }),
    ).toEqual({
      ok: true,
      name: "team",
      url: "https://commons.example.test",
      token_env: "TEAM_RELAY_TOKEN",
      token_file: null,
      project: "platform-api",
    });
    expect(store.get("team")).toEqual({
      url: "https://commons.example.test",
      token_env: "TEAM_RELAY_TOKEN",
      project: "platform-api",
    });
    expect(store.tokenFor(store.get("team"))).toBe("secret");
    expect(store.tokenForConsole(store.get("team"))).toBe("secret");
    expect(readFileSync(paths.remotes, "utf8")).not.toContain("secret");
    expect(statSync(paths.remotes).mode & 0o777).toBe(0o600);
  });

  it("loads a Python-created config and accepts a private token file", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const tokenFile = join(root, "relay.token");
    writeFileSync(tokenFile, "file-secret\n", {mode: 0o600});
    mkdirSync(paths.home, {mode: 0o700, recursive: true});
    writeFileSync(
      paths.remotes,
      `${JSON.stringify(
        {
          remotes: {
            default: {
              project: "fixture",
              token_env: "COMMONS_RELAY_TOKEN",
              token_file: tokenFile,
              url: "http://127.0.0.1:8766",
            },
          },
        },
        null,
        2,
      )}\n`,
      {mode: 0o600},
    );

    const reloaded = createRemoteConfigStore({paths, environment: {}});
    expect(reloaded.get()).toEqual({
      project: "fixture",
      token_env: "COMMONS_RELAY_TOKEN",
      token_file: tokenFile,
      url: "http://127.0.0.1:8766",
    });
    expect(reloaded.tokenFor(reloaded.get("default"))).toBe("file-secret");
  });

  it("prefers the configured environment token over a token file", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const tokenFile = join(root, "relay.token");
    writeFileSync(tokenFile, "file-secret\n", {mode: 0o600});
    const store = createRemoteConfigStore({
      paths,
      environment: {TEAM_RELAY_TOKEN: "environment-secret"},
    });

    expect(
      store.tokenFor({
        url: "http://127.0.0.1:8766",
        token_env: "TEAM_RELAY_TOKEN",
        token_file: tokenFile,
      }),
    ).toBe("environment-secret");
  });

  it("keeps an explicitly split Console token separate from the Relay token", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const store = createRemoteConfigStore({
      paths,
      environment: {
        TEAM_RELAY_TOKEN: "relay-secret",
        TEAM_CONSOLE_TOKEN: "console-secret",
      },
    });

    expect(
      store.add({
        name: "team",
        url: "https://commons.example.test",
        tokenEnv: "TEAM_RELAY_TOKEN",
        consoleTokenEnv: "TEAM_CONSOLE_TOKEN",
        project: "platform-api",
      }),
    ).toMatchObject({
      console_token_env: "TEAM_CONSOLE_TOKEN",
      console_token_file: null,
    });
    const remote = store.get("team");
    expect(store.tokenFor(remote)).toBe("relay-secret");
    expect(store.tokenForConsole(remote)).toBe("console-secret");
    const saved = readFileSync(paths.remotes, "utf8");
    expect(saved).not.toContain("relay-secret");
    expect(saved).not.toContain("console-secret");
  });

  it("rejects broad token-file permissions and missing token sources", () => {
    const root = makeTemporaryDirectory();
    const paths = createCommonsPaths({COMMONS_HOME: join(root, "home")});
    const tokenFile = join(root, "relay.token");
    writeFileSync(tokenFile, "unsafe-secret\n", {mode: 0o600});
    chmodSync(tokenFile, 0o644);
    const store = createRemoteConfigStore({paths, environment: {}});
    const remote = {
      url: "http://127.0.0.1:8766",
      token_env: "MISSING_TOKEN",
      token_file: tokenFile,
    };

    expect(() => store.tokenFor(remote)).toThrowError(
      expect.objectContaining({code: "relay_token_permissions_unsafe"}),
    );
    expect(() =>
      store.tokenFor({url: remote.url, token_env: "MISSING_TOKEN"}),
    ).toThrowError(expect.objectContaining({code: "relay_token_unavailable"}));
  });
});
