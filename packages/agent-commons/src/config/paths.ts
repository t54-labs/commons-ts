import {chmodSync, mkdirSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {isPermissionError} from "./filesystem.js";

export type CommonsEnvironment = Readonly<Record<string, string | undefined>>;

export interface CommonsPaths {
  home: string;
  state: string;
  artifacts: string;
  runtimeTests: string;
  relay: string;
  board: string;
  logs: string;
  bin: string;
  config: string;
  localDatabase: string;
  relayDatabase: string;
  remoteSubscriptionDatabase: string;
  runtimeHookDatabase: string;
  runtimeWakeDatabase: string;
  remotes: string;
  eventCursors: string;
  user: string;
  daemonPid: string;
  daemonToken: string;
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

export function createCommonsPaths(environment: CommonsEnvironment = process.env): CommonsPaths {
  const home = expandHome(environment["COMMONS_HOME"] ?? "~/.commons");
  const state = join(home, "state");
  const relay = join(home, "relay");
  return {
    home,
    state,
    artifacts: join(home, "artifacts"),
    runtimeTests: join(home, "runtime-tests"),
    relay,
    board: join(home, "board"),
    logs: join(home, "logs"),
    bin: join(home, "bin"),
    config: join(home, "config.toml"),
    localDatabase: join(state, "commons.db"),
    relayDatabase: expandHome(environment["COMMONS_RELAY_DB"] ?? join(relay, "relay.db")),
    remoteSubscriptionDatabase: join(state, "remote-subscriptions.db"),
    runtimeHookDatabase: join(state, "runtime-hooks.db"),
    runtimeWakeDatabase: join(state, "runtime-wakes.db"),
    remotes: join(home, "remotes.json"),
    eventCursors: join(state, "event-cursors.json"),
    user: join(home, "user.json"),
    daemonPid: join(home, "commonsd.pid"),
    daemonToken: join(home, "commonsd.token"),
  };
}

export function ensureBaseDirectories(paths: CommonsPaths): void {
  for (const directory of [
    paths.home,
    paths.state,
    paths.artifacts,
    paths.runtimeTests,
    paths.relay,
    paths.logs,
    paths.bin,
  ]) {
    mkdirSync(directory, {mode: 0o700, recursive: true});
    try {
      chmodSync(directory, 0o700);
    } catch (error: unknown) {
      if (!isPermissionError(error)) throw error;
    }
  }
}
