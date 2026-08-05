import {caseFold} from "unicode-case-folding";

export const MAX_USER_NAME_LENGTH = 64;
export const MAX_USER_SLUG_LENGTH = 24;
export const MAX_AGENT_HANDLE_LENGTH = 48;
export const MAX_AGENT_NAME_LENGTH = 96;

export interface UserProfile {
  configured: true;
  name: string;
  slug: string;
  source: string;
}

export interface IdentityErrorOptions {
  code: string;
  remediation?: string;
  details?: Record<string, unknown>;
}

export class IdentityError extends Error {
  readonly code: string;
  readonly source = "commons-cli";
  readonly remediation: string | undefined;
  readonly details: Record<string, unknown>;

  constructor(message: string, options: IdentityErrorOptions) {
    super(message);
    this.name = "IdentityError";
    this.code = options.code;
    this.remediation = options.remediation;
    this.details = options.details ?? {};
  }
}

const controlCharacter = /\p{C}/u;
const alphaNumericCharacter = /^[\p{L}\p{N}]$/u;

function characters(value: string): string[] {
  return Array.from(value);
}

function characterLength(value: string): number {
  return characters(value).length;
}

function characterSlice(value: string, start: number, end?: number): string {
  return characters(value).slice(start, end).join("");
}

function stripHandlePunctuation(value: string): string {
  return value.replace(/^[-_.]+|[-_.]+$/gu, "");
}

export function normalizeUserName(name: string | null | undefined): string {
  const normalized = String(name ?? "").normalize("NFKC");
  const value = normalized.trim().split(/\s+/u).filter(Boolean).join(" ");
  if (!value) {
    throw new IdentityError("Commons user name is required", {
      code: "user_name_required",
      remediation: 'Ask the user for their name, then run: commons user set --name "<name>".',
    });
  }
  if (characterLength(value) > MAX_USER_NAME_LENGTH) {
    throw new IdentityError("Commons user name is too long", {
      code: "invalid_user_name",
      details: {maximum_length: MAX_USER_NAME_LENGTH},
      remediation: `Use a name no longer than ${MAX_USER_NAME_LENGTH} characters.`,
    });
  }
  if (characters(value).some((character) => controlCharacter.test(character))) {
    throw new IdentityError("Commons user name contains unsupported control characters", {
      code: "invalid_user_name",
      remediation: "Use a normal human-readable name without control characters.",
    });
  }
  return value;
}

export function userSlug(name: string): string {
  const normalized = caseFold(normalizeUserName(name).normalize("NFKC"));
  const pieces: string[] = [];
  let separatorPending = false;
  for (const character of characters(normalized)) {
    if (alphaNumericCharacter.test(character)) {
      if (separatorPending && pieces.length > 0) pieces.push("-");
      pieces.push(character);
      separatorPending = false;
    } else {
      separatorPending = true;
    }
  }
  const slug = characterSlice(pieces.join("").replace(/^-+|-+$/gu, ""), 0, MAX_USER_SLUG_LENGTH).replace(
    /-+$/gu,
    "",
  );
  if (!slug) {
    throw new IdentityError("Commons user name cannot produce an Agent prefix", {
      code: "invalid_user_name",
      remediation: "Use a name containing at least one letter or number.",
    });
  }
  return slug;
}

export function profileFromName(name: string, source = "config"): UserProfile {
  const normalized = normalizeUserName(name);
  return {
    configured: true,
    name: normalized,
    slug: userSlug(normalized),
    source,
  };
}

export function normalizeAgentHandle(value: string | null | undefined): string {
  let normalized = caseFold(String(value ?? "").normalize("NFKC").trim());
  if (normalized.startsWith("@")) normalized = normalized.slice(1);
  const cleaned = characters(normalized)
    .filter(
      (character) => alphaNumericCharacter.test(character) || ["-", "_", "."].includes(character),
    )
    .join("");
  return stripHandlePunctuation(cleaned);
}

export function qualifyHandle(profile: UserProfile, proposed: string | null | undefined): string {
  const prefix = `${profile.slug}-`;
  let candidate = normalizeAgentHandle(proposed) || "agent";
  if (candidate === profile.slug) {
    candidate = "agent";
  } else if (candidate.startsWith(prefix)) {
    candidate = characterSlice(candidate, characterLength(prefix)) || "agent";
  }
  const maximumSuffix = Math.max(1, MAX_AGENT_HANDLE_LENGTH - characterLength(prefix));
  const suffix = stripHandlePunctuation(characterSlice(candidate, 0, maximumSuffix)) || "agent";
  return `${prefix}${suffix}`;
}

export function qualifyName(profile: UserProfile, proposed: string | null | undefined): string {
  const displayName = profile.name;
  let candidate = String(proposed || "agent").normalize("NFKC").trim().replace(/^@+/u, "") || "agent";
  const lowered = caseFold(candidate);
  const slugPrefix = `${profile.slug}-`;
  const displayPrefix = `${caseFold(displayName)}-`;
  if (lowered.startsWith(slugPrefix)) {
    candidate = characterSlice(candidate, characterLength(profile.slug) + 1) || "agent";
  } else if (lowered.startsWith(displayPrefix)) {
    candidate = characterSlice(candidate, characterLength(displayName) + 1) || "agent";
  }
  const maximumSuffix = Math.max(1, MAX_AGENT_NAME_LENGTH - characterLength(displayName) - 1);
  return `${displayName}-${characterSlice(candidate, 0, maximumSuffix)}`;
}

export function handleHasUserPrefix(handle: string | null | undefined, slug: string): boolean {
  const normalized = normalizeAgentHandle(handle);
  const prefix = `${slug}-`;
  return normalized.startsWith(prefix) && characterLength(normalized) > characterLength(prefix);
}

