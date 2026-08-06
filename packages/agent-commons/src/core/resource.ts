import {CommonsError, RelayError} from "../contracts/index.js";

export function canonicalLocalResourceId(resourceId: string): string {
  const canonical = resourceId.trim().toLowerCase();
  if (canonical.length > 0) return canonical;
  throw new CommonsError("resource id must not be empty", {
    code: "invalid_resource_id",
    details: {resource_id: resourceId},
  });
}

export function canonicalResourceId(resourceId: string): string {
  const value = String(resourceId).normalize("NFKC").trim();
  if (!value.includes(":")) {
    throw new RelayError("resource id requires a namespace", {
      code: "invalid_resource_id",
      details: {resource_id: resourceId},
      remediation: "Use <namespace>:<scope>/<name>, for example deploy-slot:project/staging.",
    });
  }
  const separator = value.indexOf(":");
  const namespace = value.slice(0, separator).trim().toLowerCase();
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(namespace)) {
    throw new RelayError("invalid resource namespace", {
      code: "invalid_resource_id",
      details: {resource_id: resourceId, namespace},
      remediation: "Use a lowercase namespace containing letters, digits, and hyphens.",
    });
  }
  const target = value.slice(separator + 1).replaceAll("\\", "/").trim().toLowerCase();
  if (!target || Array.from(target).some((character) => /\s/u.test(character) || character.codePointAt(0)! < 32)) {
    throw new RelayError("invalid resource target", {
      code: "invalid_resource_id",
      details: {resource_id: resourceId},
      remediation: "Use a non-empty slash-delimited target without whitespace.",
    });
  }
  const segments: string[] = [];
  for (const segment of target.split("/")) {
    if (!segment || segment === ".") continue;
    if (segment === "..") {
      throw new RelayError("resource target cannot contain parent traversal", {
        code: "invalid_resource_id",
        details: {resource_id: resourceId},
      });
    }
    segments.push(segment);
  }
  if (segments.length === 0) {
    throw new RelayError("invalid resource target", {
      code: "invalid_resource_id",
      details: {resource_id: resourceId},
    });
  }
  return `${namespace}:${segments.join("/")}`;
}
