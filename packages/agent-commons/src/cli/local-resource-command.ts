import type {LocalCoordinator} from "../local/index.js";
import {parseOptions} from "./argv.js";
import {
  localCommand,
  localPositional,
  localUsage,
} from "./local-command-support.js";
import type {LocalCommandResult} from "./local-command-support.js";

export function executeLocalResourceCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(["resource"], "{list,show,alias} ...");
  const selected = localCommand(
    argv,
    ["list", "show", "alias"],
    "resource_cmd",
    commandUsage,
  );
  if (selected.command === "list") {
    parseOptions(selected.rest, [], localUsage(["resource", "list"]));
    return {value: coordinator.listResources(), exitCode: 0};
  }
  if (selected.command === "show") {
    const resource = localPositional(
      selected.rest,
      "resource_id",
      localUsage(["resource", "show"], "resource_id"),
    );
    parseOptions(resource.rest, [], localUsage(["resource", "show"], "resource_id"));
    return {value: coordinator.showResource(resource.value), exitCode: 0};
  }

  const aliasUsage = localUsage(["resource", "alias"], "{add} ...");
  const aliasCommand = localCommand(selected.rest, ["add"], "alias_cmd", aliasUsage);
  const addUsage = localUsage(
    ["resource", "alias", "add"],
    "alias canonical_resource",
  );
  const alias = localPositional(aliasCommand.rest, "alias", addUsage);
  const canonical = localPositional(alias.rest, "canonical_resource", addUsage);
  parseOptions(canonical.rest, [], addUsage);
  return {
    value: coordinator.addResourceAlias(alias.value, canonical.value),
    exitCode: 0,
  };
}
