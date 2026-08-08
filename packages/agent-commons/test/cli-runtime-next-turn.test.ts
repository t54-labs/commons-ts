import {mkdtempSync, mkdirSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {runCli, type CliIo} from "../src/cli/index.js";
import {createCommonsPaths} from "../src/config/index.js";
import {createRelayServer, type RelayServer} from "../src/relay/index.js";
import type {RuntimeWakeRuntime} from "../src/runtime-adapters/index.js";
import {openRuntimeWakeStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];
const relayServers: RelayServer[] = [];

interface Invocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

interface NativeFixture {
  runtime: RuntimeWakeRuntime;
  marker: string;
  startupEvent: string;
  resumeEvent: string;
  promptEvent: string;
  startupInput: Record<string, unknown>;
  resumeInput: Record<string, unknown>;
  laterResumeInput: Record<string, unknown>;
  promptInput: Record<string, unknown>;
  nextPromptInput: Record<string, unknown>;
  context(payload: Record<string, unknown>): string;
}

function temporaryRoot(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-cli-runtime-next-turn-"));
  temporaryDirectories.push(root);
  return root;
}

function invocation(environment: Record<string, string>, cwd: string) {
  return async (argv: readonly string[], stdin?: unknown): Promise<Invocation> => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const io: CliIo = {
      stdout: (value) => stdout.push(value),
      stderr: (value) => stderr.push(value),
    };
    const exitCode = await runCli(argv, {
      environment,
      cwd,
      io,
      ...(stdin === undefined ? {} : {stdin: async () => JSON.stringify(stdin)}),
    });
    return {exitCode, stdout: stdout.join(""), stderr: stderr.join("")};
  };
}

function hookArgs(fixture: NativeFixture, event: string): string[] {
  return [
    "--json",
    "runtime",
    "hook",
    "--target",
    fixture.runtime,
    "--managed-by",
    fixture.marker,
    ...(fixture.runtime === "codex" ? [] : ["--expected-event", event]),
  ];
}

function fixture(runtime: RuntimeWakeRuntime, workspace: string): NativeFixture {
  if (runtime === "codex") {
    const common = {
      session_id: "codex-next-turn-session",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
    };
    return {
      runtime,
      marker: "commons-runtime-codex-v1",
      startupEvent: "SessionStart",
      resumeEvent: "SessionStart",
      promptEvent: "UserPromptSubmit",
      startupInput: {...common, hook_event_name: "SessionStart", source: "startup"},
      resumeInput: {...common, hook_event_name: "SessionStart", source: "resume"},
      laterResumeInput: {...common, hook_event_name: "SessionStart", source: "resume"},
      promptInput: {
        ...common,
        hook_event_name: "UserPromptSubmit",
        turn_id: "turn_1",
        prompt: "SECRET NATIVE PROMPT",
      },
      nextPromptInput: {
        ...common,
        hook_event_name: "UserPromptSubmit",
        turn_id: "turn_2",
        prompt: "SECOND SECRET NATIVE PROMPT",
      },
      context: (payload) => String(
        (payload["hookSpecificOutput"] as Record<string, unknown>)["additionalContext"],
      ),
    };
  }
  if (runtime === "claude-code") {
    const common = {
      session_id: "claude-next-turn-session",
      transcript_path: "/private/transcript.jsonl",
      cwd: workspace,
    };
    return {
      runtime,
      marker: "commons-runtime-claude-v1",
      startupEvent: "SessionStart",
      resumeEvent: "SessionStart",
      promptEvent: "UserPromptSubmit",
      startupInput: {
        ...common,
        hook_event_name: "SessionStart",
        source: "startup",
        model: "private-model",
      },
      resumeInput: {
        ...common,
        hook_event_name: "SessionStart",
        source: "resume",
        model: "private-model",
      },
      laterResumeInput: {
        ...common,
        hook_event_name: "SessionStart",
        source: "resume",
        model: "private-model",
      },
      promptInput: {
        ...common,
        hook_event_name: "UserPromptSubmit",
        prompt_id: "prompt_1",
        prompt: "SECRET NATIVE PROMPT",
      },
      nextPromptInput: {
        ...common,
        hook_event_name: "UserPromptSubmit",
        prompt_id: "prompt_2",
        prompt: "SECOND SECRET NATIVE PROMPT",
      },
      context: (payload) => String(
        (payload["hookSpecificOutput"] as Record<string, unknown>)["additionalContext"],
      ),
    };
  }
  const common = {
    clineVersion: "3.0.51",
    taskId: "cline-next-turn-task",
    sessionContext: {rootSessionId: "cline-next-turn-root"},
    workspaceRoots: [workspace],
    userId: "private-user",
    agent_id: "private-native-agent",
    parent_agent_id: null,
  };
  return {
    runtime,
    marker: "commons-runtime-cline-v1",
    startupEvent: "agent_start",
    resumeEvent: "agent_resume",
    promptEvent: "prompt_submit",
    startupInput: {
      ...common,
      hookName: "agent_start",
      timestamp: "2026-08-08T10:40:00.000Z",
    },
    resumeInput: {
      ...common,
      hookName: "agent_resume",
      timestamp: "2026-08-08T10:43:00.000Z",
    },
    laterResumeInput: {
      ...common,
      hookName: "agent_resume",
      timestamp: "2026-08-08T10:44:00.000Z",
    },
    promptInput: {
      ...common,
      hookName: "prompt_submit",
      timestamp: "2026-08-08T10:41:00.000Z",
      userPromptSubmit: {prompt: "SECRET NATIVE PROMPT"},
    },
    nextPromptInput: {
      ...common,
      hookName: "prompt_submit",
      timestamp: "2026-08-08T10:42:00.000Z",
      userPromptSubmit: {prompt: "SECOND SECRET NATIVE PROMPT"},
    },
    context: (payload) => String(payload["contextModification"]),
  };
}

afterEach(async () => {
  await Promise.all(relayServers.splice(0).map(async (server) => server.close()));
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("native runtime next-turn delivery over a real Relay", () => {
  it.each(["codex", "claude-code", "cline"] as const)(
    "delivers durable attention through the %s hook without reading or acknowledging content",
    async (runtime) => {
      const root = temporaryRoot();
      const commonsHome = join(root, "client-home");
      const workspace = join(root, "workspace");
      mkdirSync(workspace, {recursive: true});
      const relay = createRelayServer({
        paths: createCommonsPaths({COMMONS_HOME: join(root, "relay-home")}),
        token: "fixture-secret",
      });
      relayServers.push(relay);
      const address = await relay.listen({host: "127.0.0.1", port: 0});
      const environment = {
        HOME: join(root, "home"),
        COMMONS_HOME: commonsHome,
        COMMONS_RELAY_TOKEN: "fixture-secret",
        PATH: "",
      };
      const invoke = invocation(environment, workspace);
      const native = fixture(runtime, workspace);

      expect((await invoke(["--json", "user", "set", "--name", "Sergio"])).exitCode).toBe(0);
      expect((await invoke([
        "--json",
        "remote",
        "add",
        "default",
        "--url",
        address.url,
        "--project",
        "fixture",
      ])).exitCode).toBe(0);
      expect((await invoke([
        "--json",
        "scope",
        "enroll",
        "--workspace",
        workspace,
        "--mode",
        "remote",
        "--remote",
        "default",
        "--project",
        "fixture",
        "--scope",
        "work",
      ])).exitCode).toBe(0);

      const startup = await invoke(
        hookArgs(native, native.startupEvent),
        native.startupInput,
      );
      expect(startup.exitCode, startup.stderr).toBe(0);
      const startupContext = native.context(JSON.parse(startup.stdout) as Record<string, unknown>);
      const agentId = /Agent ID: (agent_[a-z0-9]+)/u.exec(startupContext)?.[1];
      expect(agentId).toMatch(/^agent_[a-z0-9]+$/u);

      const listed = await invoke(["--json", "remote", "agent", "list"]);
      expect(listed.exitCode, listed.stderr).toBe(0);
      const reader = (JSON.parse(listed.stdout) as Array<Record<string, unknown>>)
        .find((agent) => agent["agent_id"] === agentId);
      expect(reader).toBeDefined();
      const senderRegistration = await invoke([
        "--json",
        "remote",
        "agent",
        "register",
        "--runtime",
        "codex",
        "--handle",
        `sender-${runtime}`,
      ]);
      expect(senderRegistration.exitCode, senderRegistration.stderr).toBe(0);
      const sender = JSON.parse(senderRegistration.stdout) as Record<string, unknown>;
      const messageFile = join(root, `private-${runtime}.txt`);
      const privateBody = `PRIVATE ${runtime} COORDINATION BODY`;
      writeFileSync(messageFile, privateBody, "utf8");
      const sent = await invoke([
        "--json",
        "remote",
        "msg",
        "send",
        String(reader?.["contact_code"]),
        "--file",
        messageFile,
        "--sender",
        String(sender["agent_id"]),
        "--type",
        "context",
      ]);
      expect(sent.exitCode, sent.stderr).toBe(0);
      const message = JSON.parse(sent.stdout) as Record<string, unknown>;

      const paths = createCommonsPaths(environment);
      const wakeScope = {
        remote: "default",
        project: "fixture",
        subscriber: `subscriber-${runtime}`,
      };
      const wake = openRuntimeWakeStore({paths});
      wake.upsertTarget({
        ...wakeScope,
        agent_id: String(agentId),
        runtime,
        mode: "next_turn",
        workspace,
      });
      wake.reconcileUnreadMessages({
        ...wakeScope,
        agent_id: String(agentId),
        event_id: 1,
        message_ids: [String(message["message_id"])],
        window_complete: true,
      });
      wake.close();

      const prompt = await invoke(
        hookArgs(native, native.promptEvent),
        native.promptInput,
      );
      expect(prompt.exitCode, prompt.stderr).toBe(0);
      const promptPayload = JSON.parse(prompt.stdout) as Record<string, unknown>;
      const promptContext = native.context(promptPayload);
      expect(promptContext).toContain("Commons attention: 1 new durable coordination update is waiting");
      expect(promptContext).not.toContain(String(message["message_id"]));
      expect(promptContext).not.toContain(privateBody);
      expect(JSON.stringify(promptPayload)).not.toContain("SECRET NATIVE PROMPT");

      let inspected = openRuntimeWakeStore({paths});
      expect(inspected.listNotifications(wakeScope)).toEqual([
        expect.objectContaining({
          message_id: message["message_id"],
          state: "delivered",
        }),
      ]);
      inspected.close();

      const inbox = await invoke([
        "--json",
        "remote",
        "inbox",
        "--agent",
        String(agentId),
        "--unread-only",
        "--limit",
        "500",
      ]);
      expect(inbox.exitCode, inbox.stderr).toBe(0);
      expect(JSON.parse(inbox.stdout)).toMatchObject({
        messages: [expect.objectContaining({
          message_id: message["message_id"],
          acknowledged_by_agent: false,
        })],
      });

      const replay = await invoke(
        hookArgs(native, native.promptEvent),
        native.promptInput,
      );
      expect(replay.exitCode, replay.stderr).toBe(0);
      expect(native.context(JSON.parse(replay.stdout) as Record<string, unknown>))
        .toBe(promptContext);

      const nextPrompt = await invoke(
        hookArgs(native, native.promptEvent),
        native.nextPromptInput,
      );
      expect(nextPrompt.exitCode, nextPrompt.stderr).toBe(0);
      const nextContext = native.context(
        JSON.parse(nextPrompt.stdout) as Record<string, unknown>,
      );
      expect(nextContext).toContain("Unread messages: 1");
      expect(nextContext).not.toContain("Commons attention:");
      inspected = openRuntimeWakeStore({paths});
      expect(inspected.listNotifications(wakeScope)).toEqual([
        expect.objectContaining({state: "delivered"}),
      ]);
      inspected.close();

      const baselineResume = await invoke(
        hookArgs(native, native.resumeEvent),
        native.resumeInput,
      );
      expect(baselineResume.exitCode, baselineResume.stderr).toBe(0);
      expect(native.context(JSON.parse(baselineResume.stdout) as Record<string, unknown>))
        .not.toContain("Commons attention:");

      inspected = openRuntimeWakeStore({paths});
      inspected.reconcileUnreadMessages({
        ...wakeScope,
        agent_id: String(agentId),
        event_id: 2,
        message_ids: [String(message["message_id"]), `msg_resume_${runtime}`],
        window_complete: true,
      });
      inspected.close();
      const resumedAfterArrival = await invoke(
        hookArgs(native, native.resumeEvent),
        native.laterResumeInput,
      );
      expect(resumedAfterArrival.exitCode, resumedAfterArrival.stderr).toBe(0);
      const resumeContext = native.context(
        JSON.parse(resumedAfterArrival.stdout) as Record<string, unknown>,
      );
      expect(resumeContext).toContain(
        "Commons attention: 1 new durable coordination update is waiting",
      );
      const repeatedResume = await invoke(
        hookArgs(native, native.resumeEvent),
        native.laterResumeInput,
      );
      expect(repeatedResume.exitCode, repeatedResume.stderr).toBe(0);
      expect(native.context(JSON.parse(repeatedResume.stdout) as Record<string, unknown>))
        .toBe(resumeContext);

      inspected = openRuntimeWakeStore({paths});
      expect(inspected.listNotifications(wakeScope)).toEqual([
        expect.objectContaining({message_id: message["message_id"], state: "delivered"}),
        expect.objectContaining({message_id: `msg_resume_${runtime}`, state: "delivered"}),
      ]);
      inspected.close();
    },
  );
});
