import {join} from "node:path";

export type SkillInstallScope = "project" | "user";
export type SkillRuntime = "claude" | "cline" | "codex";
export type SkillAlternativeKind = "competing" | "legacy";

export interface SkillLayoutRoots {
  home: string;
  project: string;
}

export interface SkillInstallationLayout {
  canonical: string;
  alternatives: Array<{path: string; kind: SkillAlternativeKind}>;
}

export function skillInstallationLayout(
  runtime: SkillRuntime,
  scope: SkillInstallScope,
  roots: SkillLayoutRoots,
): SkillInstallationLayout {
  const base = scope === "user" ? roots.home : roots.project;
  if (runtime === "codex") {
    return {
      canonical: join(base, ".agents", "skills", "commons"),
      alternatives:
        scope === "user"
          ? [{path: join(roots.home, ".codex", "skills", "commons"), kind: "legacy"}]
          : [],
    };
  }
  if (runtime === "claude") {
    return {
      canonical: join(base, ".claude", "skills", "commons"),
      alternatives: [],
    };
  }
  return {
    canonical: join(base, ".cline", "skills", "commons"),
    alternatives: [
      {path: join(base, ".agents", "skills", "commons"), kind: "competing"},
      ...(scope === "project"
        ? [
            {
              path: join(roots.project, ".clinerules", "skills", "commons"),
              kind: "legacy" as const,
            },
          ]
        : []),
    ],
  };
}

export function clineBootstrapRulePath(
  scope: SkillInstallScope,
  roots: SkillLayoutRoots,
): string {
  return join(scope === "user" ? roots.home : roots.project, ".cline", "rules", "commons-bootstrap.md");
}
