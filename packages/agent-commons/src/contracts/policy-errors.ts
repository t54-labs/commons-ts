import {CommonsError} from "./errors.js";

export class PolicyDenied extends CommonsError {
  constructor(
    message: string,
    details: Record<string, unknown>,
    code = "policy_denied",
    remediation?: string,
  ) {
    super(message, {
      code,
      source: "commons-policy",
      details,
      ...(remediation === undefined ? {} : {remediation}),
    });
    this.name = "PolicyDenied";
  }
}
