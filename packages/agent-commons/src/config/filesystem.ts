export function isPermissionError(error: unknown): boolean {
  if (error === null || typeof error !== "object" || !("code" in error)) return false;
  const code = String(error.code);
  return code === "EACCES" || code === "EPERM";
}

