export function posixShellQuote(value: string): string {
  if (/^[A-Za-z0-9_@%+=:,./-]+$/u.test(value)) return value;
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

export function posixShellJoin(parts: readonly string[]): string {
  return parts.map(posixShellQuote).join(" ");
}
