import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  statSync,
} from "node:fs";
import {readBoundedTextFileDescriptor} from "../config/filesystem.js";
import {CommonsError} from "../contracts/index.js";

export const MAX_CLI_FILE_INPUT_BYTES = 1_048_576;

export interface CliFileInputOptions {
  label: string;
  unreadableCode: string;
  tooLargeCode: string;
  maximumBytes?: number;
}

export function readCliFileInput(
  path: string,
  options: CliFileInputOptions,
): string {
  const maximumBytes = options.maximumBytes ?? MAX_CLI_FILE_INPUT_BYTES;
  let descriptor: number | null = null;
  try {
    const before = statSync(path);
    if (!before.isFile()) {
      throw new CommonsError(`${options.label} is not a regular file: ${path}`, {
        code: options.unreadableCode,
        details: {file: path},
      });
    }
    descriptor = openSync(
      path,
      constants.O_RDONLY | (constants.O_NONBLOCK ?? 0),
    );
    const metadata = fstatSync(descriptor);
    if (
      !metadata.isFile()
      || metadata.dev !== before.dev
      || metadata.ino !== before.ino
    ) {
      throw new CommonsError(`${options.label} is not a regular file: ${path}`, {
        code: options.unreadableCode,
        details: {file: path},
      });
    }
    if (metadata.size > maximumBytes) {
      throw new CommonsError(
        `${options.label} exceeds the ${String(maximumBytes)} byte limit: ${path}`,
        {
          code: options.tooLargeCode,
          details: {file: path, maximum_bytes: maximumBytes, actual_bytes: metadata.size},
        },
      );
    }
    const content = readBoundedTextFileDescriptor(descriptor, maximumBytes);
    if (content === null) {
      throw new CommonsError(
        `${options.label} exceeds the ${String(maximumBytes)} byte limit: ${path}`,
        {
          code: options.tooLargeCode,
          details: {file: path, maximum_bytes: maximumBytes},
        },
      );
    }
    return content;
  } catch (error: unknown) {
    if (error instanceof CommonsError) throw error;
    throw new CommonsError(`${options.label} cannot be read: ${path}`, {
      code: options.unreadableCode,
      details: {file: path},
      cause: error,
    });
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}
