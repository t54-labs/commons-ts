import {CommonsError} from "./errors.js";

export interface RemoteClientErrorOptions {
  code?: string;
  source?: string;
  details?: Record<string, unknown>;
  remediation?: string;
  cause?: unknown;
}

export class RemoteClientError extends CommonsError {
  constructor(message: string, options: RemoteClientErrorOptions = {}) {
    super(message, {
      code: options.code ?? "remote_client_error",
      source: options.source ?? "commons-client",
      ...(options.details === undefined ? {} : {details: options.details}),
      ...(options.remediation === undefined ? {} : {remediation: options.remediation}),
      ...(options.cause === undefined ? {} : {cause: options.cause}),
    });
    this.name = "RemoteClientError";
  }
}
