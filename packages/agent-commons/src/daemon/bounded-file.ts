import {
  closeSync,
  constants,
  fstatSync,
  openSync,
} from "node:fs";
import {readBoundedTextFileDescriptor} from "../config/filesystem.js";

function nodeErrorCode(error: unknown): string | null {
  return error !== null && typeof error === "object" && "code" in error
    ? String(error.code)
    : null;
}

export function readBoundedDaemonTextFile(
  path: string,
  maximumBytes: number,
): string | null {
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
    );
  } catch (error: unknown) {
    if (["ELOOP", "ENOENT"].includes(nodeErrorCode(error) ?? "")) return null;
    throw error;
  }
  try {
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile()
      || metadata.nlink !== 1
      || metadata.size > maximumBytes
      || (typeof process.getuid === "function" && metadata.uid !== process.getuid())
    ) {
      return null;
    }
    return readBoundedTextFileDescriptor(descriptor, maximumBytes);
  } finally {
    closeSync(descriptor);
  }
}
