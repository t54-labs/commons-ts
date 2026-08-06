import {readFileSync} from "node:fs";
import {CommonsError} from "../contracts/index.js";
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

function optionalBody(argv: readonly string[]): {body: string | undefined; rest: readonly string[]} {
  const value = argv[0];
  return value !== undefined && !value.startsWith("--")
    ? {body: value, rest: argv.slice(1)}
    : {body: undefined, rest: argv};
}

function messageBody(body: string | undefined, file: string | undefined): string {
  if (file !== undefined) {
    try {
      return readFileSync(file, "utf8");
    } catch (error: unknown) {
      throw new CommonsError(`message file cannot be read: ${file}`, {
        code: "message_file_unreadable",
        details: {file},
        cause: error,
      });
    }
  }
  if (body !== undefined) return body;
  throw new CommonsError("message body requires a positional body or --file");
}

export function executeLocalInboxCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const usage = localUsage(["inbox"], "[--agent AGENT]");
  const options = parseOptions(argv, [{name: "--agent"}], usage);
  return {value: coordinator.listMessages(option(options, "agent") ?? null), exitCode: 0};
}

export function executeLocalMessageCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(
    ["msg"],
    "{send,broadcast,inbox,read,reply,ack} ...",
  );
  const selected = localCommand(
    argv,
    ["send", "broadcast", "inbox", "read", "reply", "ack"],
    "msg_cmd",
    commandUsage,
  );

  if (selected.command === "send") {
    const usage = localUsage(
      ["msg", "send"],
      "recipient [body] [--file FILE] [--sender SENDER] [--task TASK] [--type TYPE]",
    );
    const recipient = localPositional(selected.rest, "recipient", usage);
    const body = optionalBody(recipient.rest);
    const options = parseOptions(
      body.rest,
      [{name: "--file"}, {name: "--sender"}, {name: "--task"}, {name: "--type"}],
      usage,
    );
    return {
      value: coordinator.sendMessage({
        body: messageBody(body.body, option(options, "file")),
        senderAgentId: option(options, "sender") ?? null,
        recipientAgentId: recipient.value.startsWith("@")
          ? recipient.value.slice(1)
          : recipient.value,
        taskId: option(options, "task") ?? null,
        messageType: option(options, "type") ?? "note",
      }),
      exitCode: 0,
    };
  }

  if (selected.command === "broadcast") {
    const usage = localUsage(
      ["msg", "broadcast"],
      "[body] [--file FILE] [--resource RESOURCE] [--sender SENDER] [--task TASK] [--type TYPE]",
    );
    const body = optionalBody(selected.rest);
    const options = parseOptions(
      body.rest,
      [
        {name: "--file"},
        {name: "--resource"},
        {name: "--sender"},
        {name: "--task"},
        {name: "--type"},
      ],
      usage,
    );
    return {
      value: coordinator.sendMessage({
        body: messageBody(body.body, option(options, "file")),
        senderAgentId: option(options, "sender") ?? null,
        recipientAgentId: null,
        taskId: option(options, "task") ?? null,
        messageType: option(options, "type") ?? "broadcast",
      }),
      exitCode: 0,
    };
  }

  if (selected.command === "inbox") {
    const usage = localUsage(["msg", "inbox"], "[--agent AGENT]");
    const options = parseOptions(selected.rest, [{name: "--agent"}], usage);
    return {value: coordinator.listMessages(option(options, "agent") ?? null), exitCode: 0};
  }

  const usage = localUsage(
    ["msg", selected.command],
    selected.command === "reply" ? "message_id body [--sender SENDER]" : "message_id",
  );
  const message = localPositional(selected.rest, "message_id", usage);
  if (selected.command === "reply") {
    const body = localPositional(message.rest, "body", usage);
    const options = parseOptions(body.rest, [{name: "--sender"}], usage);
    return {
      value: coordinator.replyMessage(
        message.value,
        body.value,
        option(options, "sender") ?? null,
      ),
      exitCode: 0,
    };
  }
  parseOptions(message.rest, [], usage);
  return {
    value:
      selected.command === "read"
        ? coordinator.readMessage(message.value)
        : coordinator.ackMessage(message.value),
    exitCode: 0,
  };
}
