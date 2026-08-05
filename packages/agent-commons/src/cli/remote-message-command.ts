import {readFileSync} from "node:fs";
import {CommonsError} from "../contracts/index.js";
import {CliUsageError, parseOptions} from "./argv.js";
import {
  remoteCommand,
  remoteOption,
  remoteUsage,
  scopedProject,
  withRemoteClient,
} from "./remote-support.js";
import type {RemoteCommandContext, RemoteCommandResult} from "./remote-support.js";

function positional(
  argv: readonly string[],
  destination: string,
  usage: string,
): {value: string; rest: readonly string[]} {
  const value = argv[0];
  if (!value || value.startsWith("--")) {
    throw new CliUsageError(`the following arguments are required: ${destination}`, usage);
  }
  return {value, rest: argv.slice(1)};
}

function optionalBody(argv: readonly string[]): {body: string | undefined; rest: readonly string[]} {
  const value = argv[0];
  return value !== undefined && !value.startsWith("--")
    ? {body: value, rest: argv.slice(1)}
    : {body: undefined, rest: argv};
}

function bodyValue(body: string | undefined, file: string | undefined): string {
  if (file) {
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

function integerOption(value: string | undefined, name: string, usage: string): number {
  const raw = value ?? "50";
  if (!/^[+-]?\d+$/u.test(raw.trim())) {
    throw new CliUsageError(`argument --${name}: invalid int value: '${raw}'`, usage);
  }
  const result = Number(raw);
  if (!Number.isSafeInteger(result)) {
    throw new CliUsageError(`argument --${name}: invalid int value: '${raw}'`, usage);
  }
  return result;
}

async function executeInbox(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = remoteUsage(
    ["remote", "msg", "inbox"],
    "[--remote REMOTE] [--project PROJECT] --agent AGENT [--unread-only] [--limit LIMIT] [--cursor CURSOR] [--before MESSAGE_ID] [--items-only]",
  );
  const options = parseOptions(
    argv,
    [
      {name: "--remote"},
      {name: "--project"},
      {name: "--agent", required: true},
      {name: "--unread-only", flag: true},
      {name: "--limit"},
      {name: "--cursor"},
      {name: "--before"},
      {name: "--items-only", flag: true},
    ],
    commandUsage,
  );
  const remote = remoteOption(options, "remote") ?? "default";
  const project = remoteOption(options, "project") ?? scopedProject(context, remote);
  const cursor = remoteOption(options, "cursor");
  const beforeMessageId = remoteOption(options, "before");
  const result = await withRemoteClient(context, remote, project, async (client) =>
    client.inbox(
      remoteOption(options, "agent") ?? "",
      {
        unreadOnly: remoteOption(options, "unread-only") === "true",
        limit: integerOption(remoteOption(options, "limit"), "limit", commandUsage),
        ...(cursor === undefined ? {} : {cursor}),
        ...(beforeMessageId === undefined ? {} : {beforeMessageId}),
      },
      project,
    ),
  );
  return {
    value: remoteOption(options, "items-only") === "true" ? result.messages : result,
    exitCode: 0,
  };
}

export async function executeRemoteMessageCommand(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  const commandUsage = remoteUsage(
    ["remote", "msg"],
    "{send,broadcast,inbox,get,read,ack} ...",
  );
  const selected = remoteCommand(
    argv,
    ["send", "broadcast", "inbox", "get", "read", "ack"],
    "remote_msg_cmd",
    commandUsage,
  );
  if (selected.command === "inbox") return executeInbox(selected.rest, context);

  if (selected.command === "send" || selected.command === "broadcast") {
    const direct = selected.command === "send";
    const recipient = direct
      ? positional(
          selected.rest,
          "recipient",
          remoteUsage(["remote", "msg", "send"], "recipient [body] --sender AGENT"),
        )
      : {value: "broadcast", rest: selected.rest};
    const body = optionalBody(recipient.rest);
    const options = parseOptions(
      body.rest,
      [
        {name: "--file"},
        {name: "--remote"},
        {name: "--project"},
        {name: "--sender", required: true},
        {name: "--thread"},
        {name: "--type"},
      ],
      remoteUsage(
        ["remote", "msg", selected.command],
        `${direct ? "recipient " : ""}[body] [--file FILE] [--remote REMOTE] [--project PROJECT] --sender AGENT [--thread THREAD] [--type TYPE]`,
      ),
    );
    const remote = remoteOption(options, "remote") ?? "default";
    const project = remoteOption(options, "project") ?? scopedProject(context, remote);
    return {
      value: await withRemoteClient(context, remote, project, async (client) =>
        client.sendMessage(
          {
            sender_agent_id: remoteOption(options, "sender"),
            recipient: recipient.value,
            thread_id: remoteOption(options, "thread") ?? null,
            message_type:
              remoteOption(options, "type") ?? (direct ? "note" : "broadcast"),
            body: bodyValue(body.body, remoteOption(options, "file")),
          },
          project,
        ),
      ),
      exitCode: 0,
    };
  }

  const message = positional(
    selected.rest,
    "message_id",
    remoteUsage(
      ["remote", "msg", selected.command],
      "message_id [--remote REMOTE] [--project PROJECT] --agent AGENT",
    ),
  );
  const options = parseOptions(
    message.rest,
    [{name: "--remote"}, {name: "--project"}, {name: "--agent", required: true}],
    remoteUsage(
      ["remote", "msg", selected.command],
      "message_id [--remote REMOTE] [--project PROJECT] --agent AGENT",
    ),
  );
  const remote = remoteOption(options, "remote") ?? "default";
  const project = remoteOption(options, "project") ?? scopedProject(context, remote);
  const agent = remoteOption(options, "agent") ?? "";
  return {
    value: await withRemoteClient(context, remote, project, async (client) =>
      selected.command === "ack"
        ? client.ackMessage(message.value, agent, project)
        : client.getMessage(message.value, agent, project),
    ),
    exitCode: 0,
  };
}

export async function executeRemoteInboxAlias(
  argv: readonly string[],
  context: RemoteCommandContext,
): Promise<RemoteCommandResult> {
  return executeInbox(argv, context);
}
