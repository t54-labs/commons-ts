import {CommonsError} from "./errors.js";

export interface RelayErrorOptions {
  code?: string;
  details?: Record<string, unknown>;
  remediation?: string;
  statusCode?: number;
  cause?: unknown;
}

export class RelayError extends CommonsError {
  readonly statusCode: number;

  constructor(message: string, options: RelayErrorOptions = {}) {
    super(message, {
      code: options.code ?? "relay_error",
      source: "commons-relay",
      ...(options.details === undefined ? {} : {details: options.details}),
      ...(options.remediation === undefined ? {} : {remediation: options.remediation}),
      ...(options.cause === undefined ? {} : {cause: options.cause}),
    });
    this.name = "RelayError";
    this.statusCode = options.statusCode ?? 400;
  }
}

export class RelayDenied extends RelayError {
  constructor(
    message: string,
    details: Record<string, unknown>,
    code = "policy_denied",
  ) {
    super(message, {code, details, statusCode: 409});
    this.name = "RelayDenied";
  }
}
