import type { VillageProject } from "./types";

function asciiCaseFold(value: string): string {
  return value.replace(/[A-Z]/g, (character) => character.toLowerCase());
}

const utf8Encoder = new TextEncoder();

function utf8Compare(left: string, right: string): number {
  const leftBytes = utf8Encoder.encode(left);
  const rightBytes = utf8Encoder.encode(right);
  const sharedLength = Math.min(leftBytes.length, rightBytes.length);
  for (let index = 0; index < sharedLength; index += 1) {
    const difference = leftBytes[index]! - rightBytes[index]!;
    if (difference !== 0) return difference;
  }
  return leftBytes.length - rightBytes.length;
}

export function orderProjectsByStableId(
  projects: readonly VillageProject[],
): VillageProject[] {
  return [...projects].sort((left, right) => {
    const caseInsensitiveOrder = utf8Compare(
      asciiCaseFold(left.project.project_id),
      asciiCaseFold(right.project.project_id),
    );
    if (caseInsensitiveOrder !== 0) return caseInsensitiveOrder;
    return utf8Compare(left.project.project_id, right.project.project_id);
  });
}
