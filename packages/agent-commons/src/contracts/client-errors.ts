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

export class RemotePolicyDenied extends RemoteClientError {
  readonly statusCode = 409;

  constructor(
    message: string,
    details: Record<string, unknown>,
    code = "policy_denied",
    remediation?: string,
  ) {
    super(message, {
      code,
      source: "commons-relay",
      details,
      ...(remediation === undefined ? {} : {remediation}),
    });
    this.name = "RemotePolicyDenied";
  }
}
