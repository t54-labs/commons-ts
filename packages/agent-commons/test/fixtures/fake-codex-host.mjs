#!/usr/bin/env node
import {execFileSync} from "node:child_process";
import {readFileSync, writeFileSync} from "node:fs";
import {join} from "node:path";

const argv = process.argv.slice(2);
if (argv.length === 1 && argv[0] === "--version") {
  process.stdout.write("codex-cli 0.0.0-fixture\n");
  process.exit(0);
}
if (argv[0] !== "exec") throw new Error("fake Codex expected the exec command");

function option(name) {
  const index = argv.indexOf(name);
  if (index < 0 || !argv[index + 1]) throw new Error(`fake Codex omitted ${name}`);
  return argv[index + 1];
}

const workspace = option("--cd");
const lastMessage = option("--output-last-message");
const hooksPath = join(process.env.CODEX_HOME, "hooks.json");
const configuration = JSON.parse(readFileSync(hooksPath, "utf8"));

function handler(event) {
  const groups = configuration.hooks?.[event];
  if (!Array.isArray(groups)) throw new Error(`fake Codex omitted ${event}`);
  const handlers = groups.flatMap((group) => Array.isArray(group?.hooks) ? group.hooks : []);
  const selected = handlers.find((candidate) =>
    typeof candidate?.command === "string"
      && candidate.command.includes("commons-runtime-codex-v1"));
  if (!selected) throw new Error(`fake Codex omitted the Commons ${event} handler`);
  return selected;
}

function invoke(event, payload) {
  const selected = handler(event);
  const output = execFileSync("/bin/sh", ["-c", selected.command], {
    cwd: workspace,
    encoding: "utf8",
    env: process.env,
    input: JSON.stringify({
      session_id: "fixture-session",
      cwd: workspace,
      hook_event_name: event,
      model: "fixture-model-must-not-persist",
      transcript_path: "/private/fixture-transcript.jsonl",
      permission_mode: "default",
      ...payload,
    }),
    maxBuffer: 1_048_576,
    timeout: 30_000,
  });
  return JSON.parse(output || "{}");
}

invoke("SessionStart", {source: "startup"});
invoke("UserPromptSubmit", {turn_id: "fixture-turn", prompt: "fixture prompt must not persist"});
const patch = "*** Begin Patch\n*** Add File: host-e2e.txt\n+authenticated codex hook e2e\n*** End Patch";
const preTool = invoke("PreToolUse", {
  turn_id: "fixture-turn",
  tool_name: "apply_patch",
  tool_use_id: "fixture-call",
  tool_input: {patch},
});
if (preTool?.hookSpecificOutput?.permissionDecision === "deny") {
  throw new Error("fake Codex protected file change was denied");
}
writeFileSync(join(workspace, "host-e2e.txt"), "authenticated codex hook e2e\n", "utf8");
invoke("PostToolUse", {
  turn_id: "fixture-turn",
  tool_name: "apply_patch",
  tool_use_id: "fixture-call",
  tool_input: {patch},
  tool_response: {content: "fixture output must not persist"},
});
invoke("Stop", {
  turn_id: "fixture-turn",
  stop_hook_active: false,
  last_assistant_message: "DONE",
});
writeFileSync(lastMessage, "DONE\n", "utf8");

for (const event of [
  {type: "thread.started", thread_id: "fixture-session"},
  {type: "turn.started"},
  {
    type: "item.completed",
    item: {
      id: "fixture-item",
      type: "file_change",
      status: "completed",
      changes: [{path: join(workspace, "host-e2e.txt"), kind: "add"}],
    },
  },
  {type: "item.completed", item: {id: "fixture-message", type: "agent_message", text: "DONE"}},
  {type: "turn.completed", usage: {input_tokens: 1, output_tokens: 1}},
]) {
  process.stdout.write(`${JSON.stringify(event)}\n`);
}
