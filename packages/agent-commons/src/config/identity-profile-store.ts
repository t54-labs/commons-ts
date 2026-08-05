import {chmodSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync} from "node:fs";
import {basename, dirname, join} from "node:path";
import {IdentityError, profileFromName} from "../core/index.js";
import type {UserProfile} from "../core/index.js";
import {isPermissionError} from "./filesystem.js";
import {
  createCommonsPaths,
  ensureBaseDirectories,
  type CommonsEnvironment,
  type CommonsPaths,
} from "./paths.js";

export interface UnconfiguredUserProfile {
  configured: false;
  name: null;
  slug: null;
  source: null;
  config: string;
}

export type LoadedUserProfile = UserProfile & {config?: string};
export type SavedUserProfile = UserProfile & {ok: true; config: string};

export interface IdentityProfileStoreOptions {
  paths?: CommonsPaths;
  environment?: CommonsEnvironment;
  processId?: number;
}

export interface IdentityProfileStore {
  load(): LoadedUserProfile | UnconfiguredUserProfile;
  save(name: string): SavedUserProfile;
  require(): LoadedUserProfile;
  ensureBaseDirectories(): void;
}

function invalidConfig(path: string): IdentityError {
  return new IdentityError(`invalid Commons user config: ${path}`, {
    code: "invalid_user_config",
    remediation: 'Run: commons user set --name "<name>".',
  });
}

export function createIdentityProfileStore(
  options: IdentityProfileStoreOptions = {},
): IdentityProfileStore {
  const environment = options.environment ?? process.env;
  const paths = options.paths ?? createCommonsPaths(environment);
  const processId = options.processId ?? process.pid;

  function ensureDirectories(): void {
    ensureBaseDirectories(paths);
  }

  function load(): LoadedUserProfile | UnconfiguredUserProfile {
    const environmentName = (environment["COMMONS_USER_NAME"] ?? "").trim();
    if (environmentName) return profileFromName(environmentName, "environment");
    if (!existsSync(paths.user)) {
      return {
        configured: false,
        name: null,
        slug: null,
        source: null,
        config: paths.user,
      };
    }

    let payload: unknown;
    try {
      payload = JSON.parse(readFileSync(paths.user, "utf8"));
    } catch {
      throw invalidConfig(paths.user);
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      throw invalidConfig(paths.user);
    }
    const name = (payload as {name?: unknown}).name;
    const profile = profileFromName(typeof name === "string" ? name : String(name ?? ""), "config");
    return {...profile, config: paths.user};
  }

  function save(name: string): SavedUserProfile {
    ensureDirectories();
    const profile = profileFromName(name, "config");
    const temporary = join(dirname(paths.user), `.${basename(paths.user)}.${processId}.tmp`);
    try {
      writeFileSync(
        temporary,
        `${JSON.stringify({version: 1, name: profile.name, slug: profile.slug}, null, 2)}\n`,
        {encoding: "utf8", mode: 0o600},
      );
      try {
        chmodSync(temporary, 0o600);
      } catch (error: unknown) {
        if (!isPermissionError(error)) throw error;
      }
      renameSync(temporary, paths.user);
    } finally {
      rmSync(temporary, {force: true});
    }
    return {...profile, ok: true, config: paths.user};
  }

  function requireProfile(): LoadedUserProfile {
    const profile = load();
    if (!profile.configured) {
      throw new IdentityError("Commons does not know the current user's name", {
        code: "user_name_required",
        details: {config: profile.config},
        remediation: 'Ask the user for their name, then run: commons user set --name "<name>".',
      });
    }
    return profile;
  }

  return {
    load,
    save,
    require: requireProfile,
    ensureBaseDirectories: ensureDirectories,
  };
}
