export interface RedactionResult {
  value: string;
  redacted: boolean;
}

export function redactSecrets(value: string): RedactionResult {
  let redacted = false;
  let result = value.replace(/sk-[A-Za-z0-9_-]{16,}/gu, () => {
    redacted = true;
    return "[REDACTED]";
  });
  result = result.replace(
    /(api[_-]?key|token|secret|password)\s*[:=]\s*([^\s'";]+)/giu,
    (_match, field: string) => {
      redacted = true;
      return `${field}=[REDACTED]`;
    },
  );
  result = result.replace(/AKIA[0-9A-Z]{16}/gu, () => {
    redacted = true;
    return "[REDACTED]";
  });
  result = result.replace(
    /([a-z][a-z0-9+.-]*:\/\/[^\s/:@]+:)([^\s/@]+)(@)/giu,
    (_match, prefix: string, _credential: string, suffix: string) => {
      redacted = true;
      return `${prefix}[REDACTED]${suffix}`;
    },
  );
  return {value: result, redacted};
}
