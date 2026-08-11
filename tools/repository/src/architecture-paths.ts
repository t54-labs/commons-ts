import {lstatSync, realpathSync} from "node:fs";
import {isAbsolute, join, relative, resolve, sep} from "node:path";

export type RuntimeCandidateResolution =
  | {kind: "outside-repository"}
  | {kind: "resolved"; target: string}
  | {kind: "unavailable"};

function pathIsOutside(root: string, path: string): boolean {
  const relation = relative(root, path);
  return relation === ".." || relation.startsWith(`..${sep}`) || isAbsolute(relation);
}

export function regularWorkspaceSource(root: string, path: string): string {
  const canonicalRoot = realpathSync(root);
  let current = canonicalRoot;
  const segments = path.split("/");
  for (const [index, segment] of segments.entries()) {
    if (!segment || segment === "." || segment === "..") {
      throw new Error("workspace source path contains an unsafe segment");
    }
    current = join(current, segment);
    let metadata: ReturnType<typeof lstatSync>;
    try {
      metadata = lstatSync(current);
    } catch {
      throw new Error("workspace source must exist as a regular file");
    }
    if (metadata.isSymbolicLink()) {
      throw new Error("workspace source must be a regular file");
    }
    const final = index === segments.length - 1;
    if ((!final && !metadata.isDirectory()) || (final && !metadata.isFile())) {
      throw new Error("workspace source must be a regular file");
    }
  }
  const canonical = realpathSync(current);
  if (pathIsOutside(canonicalRoot, canonical)) {
    throw new Error("workspace source resolves outside repository");
  }
  return canonical;
}

export function inspectRuntimeCandidate(
  root: string,
  candidate: string,
): RuntimeCandidateResolution {
  const absoluteCandidate = resolve(candidate);
  const lexicalRelation = relative(root, absoluteCandidate);
  if (pathIsOutside(root, absoluteCandidate)) {
    try {
      const canonical = realpathSync(absoluteCandidate);
      return lstatSync(canonical).isFile()
        ? {kind: "outside-repository"}
        : {kind: "unavailable"};
    } catch {
      return {kind: "unavailable"};
    }
  }

  let current = root;
  const segments = lexicalRelation.split(sep);
  for (const [index, segment] of segments.entries()) {
    current = join(current, segment);
    let metadata: ReturnType<typeof lstatSync>;
    try {
      metadata = lstatSync(current);
    } catch {
      return {kind: "unavailable"};
    }
    if (metadata.isSymbolicLink()) {
      try {
        const canonical = realpathSync(absoluteCandidate);
        if (!lstatSync(canonical).isFile()) return {kind: "unavailable"};
        return pathIsOutside(root, canonical)
          ? {kind: "outside-repository"}
          : {kind: "unavailable"};
      } catch {
        return {kind: "unavailable"};
      }
    }
    const final = index === segments.length - 1;
    if ((!final && !metadata.isDirectory()) || (final && !metadata.isFile())) {
      return {kind: "unavailable"};
    }
  }

  try {
    const canonical = realpathSync(absoluteCandidate);
    return pathIsOutside(root, canonical)
      ? {kind: "outside-repository"}
      : {kind: "resolved", target: canonical};
  } catch {
    return {kind: "unavailable"};
  }
}
