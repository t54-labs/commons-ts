import {readFileSync} from "node:fs";
import {CommonsError} from "../contracts/index.js";
import type {LocalCoordinator} from "../local/index.js";
import {parseIntegerOption, parseOptions} from "./argv.js";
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

function executeInbox(
  argv: readonly string[],
  coordinator: LocalCoordinator,
  command: readonly string[],
): LocalCommandResult {
  const usage = localUsage(
    command,
    "[--agent AGENT] [--unread-only] [--limit LIMIT] [--cursor CURSOR] [--before MESSAGE_ID] [--envelope]",
  );
  const options = parseOptions(
    argv,
    [
      {name: "--agent"},
      {name: "--unread-only", flag: true},
      {name: "--limit"},
      {name: "--cursor"},
      {name: "--before"},
      {name: "--envelope", flag: true},
    ],
    usage,
  );
  const agentId = option(options, "agent") ?? null;
  const paginated = ["unread-only", "limit", "cursor", "before", "envelope"].some(
    (name) => option(options, name) !== undefined,
  );
  if (!paginated) return {value: coordinator.listMessages(agentId), exitCode: 0};

  const cursor = option(options, "cursor");
  const beforeMessageId = option(options, "before");
  return {
    value: coordinator.fetchInbox(agentId, {
      unreadOnly: option(options, "unread-only") === "true",
      limit: parseIntegerOption(option(options, "limit"), "--limit", usage, 50),
      ...(cursor === undefined ? {} : {cursor}),
      ...(beforeMessageId === undefined ? {} : {beforeMessageId}),
    }),
    exitCode: 0,
  };
}

export function executeLocalInboxCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  return executeInbox(argv, coordinator, ["inbox"]);
}

export function executeLocalMessageCommand(
  argv: readonly string[],
  coordinator: LocalCoordinator,
): LocalCommandResult {
  const commandUsage = localUsage(
    ["msg"],
    "{send,broadcast,inbox,get,read,reply,ack} ...",
  );
  const selected = localCommand(
    argv,
    ["send", "broadcast", "inbox", "get", "read", "reply", "ack"],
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
    return executeInbox(selected.rest, coordinator, ["msg", "inbox"]);
  }

  const usage = localUsage(
    ["msg", selected.command],
    selected.command === "reply"
      ? "message_id body [--sender SENDER]"
      : selected.command === "ack"
        ? "message_id [--agent AGENT]"
        : "message_id",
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
  const options = parseOptions(
    message.rest,
    selected.command === "ack" ? [{name: "--agent"}] : [],
    usage,
  );
  return {
    value:
      selected.command === "read"
        ? coordinator.readMessage(message.value)
        : selected.command === "get"
          ? coordinator.readMessageArchive(message.value)
          : coordinator.ackMessage(message.value, option(options, "agent") ?? null),
    exitCode: 0,
  };
}
