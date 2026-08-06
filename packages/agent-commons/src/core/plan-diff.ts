import {structuredPatch} from "diff";

export interface PlanDiffVersion {
  version: number;
  summary: string | null;
  body: string | null;
}

export interface RenderPlanDiffInput {
  taskId: string;
  from: PlanDiffVersion;
  to: PlanDiffVersion;
}

function planText(plan: PlanDiffVersion): string {
  return `summary: ${plan.summary || ""}\n${plan.body || ""}`;
}

function unifiedRange(start: number, lines: number): string {
  if (lines === 1) return String(start);
  return `${start},${lines}`;
}

function renderHunkLines(lines: readonly string[]): string {
  let rendered = "";
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    if (line === undefined || line === "\\ No newline at end of file") continue;
    const next = lines[index + 1];
    rendered += next === "\\ No newline at end of file" ? line : `${line}\n`;
  }
  return rendered;
}

export function renderPlanDiff(input: RenderPlanDiffInput): string {
  const oldFileName = `${input.taskId}@v${input.from.version}`;
  const newFileName = `${input.taskId}@v${input.to.version}`;
  const patch = structuredPatch(
    oldFileName,
    newFileName,
    planText(input.from),
    planText(input.to),
    "",
    "",
    {context: 3, stripTrailingCr: false},
  );
  if (patch.hunks.length === 0) return "";

  let rendered = `--- ${oldFileName}\n+++ ${newFileName}\n`;
  for (const hunk of patch.hunks) {
    rendered += `@@ -${unifiedRange(hunk.oldStart, hunk.oldLines)} +${unifiedRange(hunk.newStart, hunk.newLines)} @@\n`;
    rendered += renderHunkLines(hunk.lines);
  }
  return rendered;
}
