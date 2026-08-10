export interface SoakProcessExitState {
  exitCode: number | null;
  signalCode: string | null;
}

export function describeSoakProcessExit(state: SoakProcessExitState): string {
  const exitCode = state.exitCode === null ? "null" : String(state.exitCode);
  const signalCode = state.signalCode ?? "null";
  return `exitCode=${exitCode} signalCode=${signalCode}`;
}
