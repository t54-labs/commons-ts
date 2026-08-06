import type {LocalCoordinator} from "../local/index.js";
import {parseOptions} from "./argv.js";
import {
  localCommand,
  localPositional,
  localUsage,
} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

function option(
  options: Record<string, string | undefined>,
  name: string,
): string | undefined {
  return options[name.replaceAll("-", "_")];
}

export function executeLocalArtifactCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
  cwd: string,
): LocalCommandResult {
  const commandUsage = localUsage(["artifact"], "{attach,list,show} ...");
  const selected = localCommand(
    argv,
    ["attach", "list", "show"],
    "artifact_cmd",
    commandUsage,
  );

  if (selected.command === "attach") {
    const usage = localUsage(
      ["artifact", "attach"],
      "[--task TASK] --type TYPE --path PATH [--visibility VISIBILITY]",
    );
    const options = parseOptions(
      selected.rest,
      [
        {name: "--task"},
        {name: "--type", required: true},
        {name: "--path", required: true},
        {name: "--visibility"},
      ],
      usage,
    );
    return {
      value: coordinator.attachArtifact({
        taskId: option(options, "task") ?? null,
        artifactType: option(options, "type") ?? "",
        sourcePath: option(options, "path") ?? "",
        visibility: option(options, "visibility") ?? "workspace",
        baseDirectory: cwd,
      }),
      exitCode: 0,
    };
  }

  if (selected.command === "list") {
    const usage = localUsage(["artifact", "list"], "[--task TASK]");
    const options = parseOptions(selected.rest, [{name: "--task"}], usage);
    return {value: coordinator.listArtifacts(option(options, "task") ?? null), exitCode: 0};
  }

  const usage = localUsage(["artifact", "show"], "artifact_id");
  const artifact = localPositional(selected.rest, "artifact_id", usage);
  parseOptions(artifact.rest, [], usage);
  return {value: coordinator.showArtifact(artifact.value), exitCode: 0};
}
