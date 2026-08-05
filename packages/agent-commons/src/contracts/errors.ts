export interface CommonsErrorOptions {
  code?: string;
  source?: string;
  remediation?: string;
  details?: Record<string, unknown>;
  cause?: unknown;
}

export class CommonsError extends Error {
  readonly code: string;
  readonly source: string;
  readonly remediation: string | undefined;
  readonly details: Record<string, unknown>;

  constructor(message: string, options: CommonsErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : {cause: options.cause});
    this.name = "CommonsError";
    this.code = options.code ?? "commons_error";
    this.source = options.source ?? "commons-cli";
    this.remediation = options.remediation;
    this.details = options.details ?? {};
  }
}

