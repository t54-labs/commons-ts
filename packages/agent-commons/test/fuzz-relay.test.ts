import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import fc from "fast-check";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import {CommonsError} from "../src/contracts/index.js";
import {createRelayServer} from "../src/relay/index.js";
import {openRelayStore} from "../src/storage/index.js";

const temporaryDirectories: string[] = [];

function makeTemporaryDirectory(prefix: string): string {
  const directory = mkdtempSync(join(tmpdir(), prefix));
  temporaryDirectories.push(directory);
  return directory;
}

function runs(defaultRuns: number): number {
  const configured = Number(process.env["COMMONS_FUZZ_RUNS"] ?? defaultRuns);
  return Number.isSafeInteger(configured) && configured >= 1 && configured <= 5_000
    ? configured
    : defaultRuns;
}

function expectDomainError(error: unknown): void {
  expect(error).toBeInstanceOf(CommonsError);
  const commons = error as CommonsError;
  expect(commons.code).toMatch(/^[a-z][a-z0-9_]*$/u);
  expect(JSON.stringify({code: commons.code, details: commons.details, message: commons.message}).length)
    .toBeLessThan(65_536);
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("deterministic Relay HTTP, cursor, and message fuzzing", () => {
  it("keeps arbitrary JSON bodies inside stable non-5xx Relay responses", async () => {
    const root = makeTemporaryDirectory("commons-http-fuzz-");
    const server = createRelayServer({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      token: "fuzz-secret",
    });
    const address = await server.listen({host: "127.0.0.1", port: 0});
    const headers = {
      Authorization: "Bearer fuzz-secret",
      "Content-Type": "application/json",
      "X-Commons-Project": "http-fuzz",
    };
    for (const [agentId, handle] of [
      ["sender", "fuzzer-sender"],
      ["reader", "fuzzer-reader"],
    ] as const) {
      const response = await fetch(`${address.url}/v1/agents/register`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          agent_id: agentId,
          runtime: "codex",
          user_name: "Fuzzer",
          handle,
        }),
      });
      expect(response.status).toBe(200);
    }

    const json = fc.jsonValue({maxDepth: 4, stringUnit: "binary"});
    const unknownRecord = fc.dictionary(
      fc.string({maxLength: 24, unit: "binary"}),
      fc.jsonValue({maxDepth: 2, stringUnit: "binary"}),
      {maxKeys: 12},
    );
    const arbitraryRequest = fc.tuple(
      fc.constantFrom(
        "/v1/agents/register",
        "/v1/agents/heartbeat",
        "/v1/messages",
        "/v1/tasks",
        "/v1/leases/acquire",
        "/v1/leases/fuzz/renew",
        "/v1/leases/fuzz/release",
        "/v1/messages/fuzz/ack",
      ),
      json,
    ).map(([path, body]) => ({path, body}));
    const validishRequest = fc.oneof(
      unknownRecord.map((extra) => ({
        path: "/v1/messages",
        body: {
          ...extra,
          body: "fuzz message",
          project_id: "http-fuzz",
          recipient: "broadcast",
          sender_agent_id: "sender",
        },
      })),
      unknownRecord.map((extra) => ({
        path: "/v1/tasks",
        body: {
          ...extra,
          owner_agent_id: "sender",
          project_id: "http-fuzz",
          status: "in_progress",
          title: "Fuzz task",
        },
      })),
      unknownRecord.map((extra) => ({
        path: "/v1/agents/heartbeat",
        body: {...extra, agent_id: "sender", project_id: "http-fuzz", status: "busy"},
      })),
      unknownRecord.map((extra) => ({
        path: "/v1/leases/acquire",
        body: {
          ...extra,
          holder_agent_id: "sender",
          mode: "exclusive",
          project_id: "http-fuzz",
          resource_id: "path:http-fuzz/shared",
          ttl: "30m",
        },
      })),
    );

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.oneof(arbitraryRequest, validishRequest),
          async ({path, body}) => {
            const response = await fetch(`${address.url}${path}`, {
              method: "POST",
              headers,
              body: JSON.stringify(body),
            });
            expect(response.status).toBeGreaterThanOrEqual(200);
            expect(response.status).toBeLessThan(500);
            const text = await response.text();
            expect(text.length).toBeLessThan(65_536);
            expect(() => JSON.parse(text)).not.toThrow();
          },
        ),
        {endOnFailure: true, numRuns: runs(300), seed: 0x10_02_06},
      );
    } finally {
      await server.close();
    }
  }, 60_000);

  it("bounds arbitrary inbox and Console cursors without corrupting durable state", () => {
    const root = makeTemporaryDirectory("commons-cursor-fuzz-");
    let sequence = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      requireUserPrefix: false,
    });
    for (const agentId of ["sender", "reader"]) {
      store.registerAgent({project_id: "cursor-fuzz", agent_id: agentId, runtime: "codex"});
    }
    for (let index = 0; index < 25; index += 1) {
      store.sendMessage({
        project_id: "cursor-fuzz",
        sender_agent_id: "sender",
        recipient: "broadcast",
        body: `message ${index}`,
      });
    }

    try {
      fc.assert(
        fc.property(
          fc.string({maxLength: 256, unit: "binary"}),
          fc.boolean(),
          (cursor, useBefore) => {
            try {
              const inbox = store.fetchInbox("cursor-fuzz", "reader", {
                limit: 500,
                ...(useBefore ? {beforeMessageId: cursor} : {cursor}),
              });
              expect(inbox.messages.length).toBeLessThanOrEqual(200);
              expect(new Set(inbox.messages.map((message) => message.message_id)).size)
                .toBe(inbox.messages.length);
            } catch (error: unknown) {
              expectDomainError(error);
            }

            try {
              const page = store.consoleMessagesPage("cursor-fuzz", "broadcast", {
                cursor,
                limit: 500,
              });
              expect(page.broadcasts.length).toBeLessThanOrEqual(100);
              expect(new Set(page.broadcasts.map((message) => message.message_id)).size)
                .toBe(page.broadcasts.length);
            } catch (error: unknown) {
              expectDomainError(error);
            }
          },
        ),
        {endOnFailure: true, numRuns: runs(400), seed: 0x10_02_07},
      );
      expect(store.integrityCheck()).toBe("ok");
      expect(store.fetchInbox("cursor-fuzz", "reader", {limit: 500}).messages).toHaveLength(25);
    } finally {
      store.close();
    }
  });

  it("accepts or rejects arbitrary message payload fields without leaking implementation errors", () => {
    const root = makeTemporaryDirectory("commons-message-fuzz-");
    let sequence = 0;
    const store = openRelayStore({
      paths: createCommonsPaths({COMMONS_HOME: join(root, "home")}),
      makeId: (prefix) => `${prefix}_${String(++sequence).padStart(16, "0")}`,
      requireUserPrefix: false,
    });
    for (const agentId of ["sender", "reader"]) {
      store.registerAgent({project_id: "message-fuzz", agent_id: agentId, runtime: "codex"});
    }
    const extra = fc.dictionary(
      fc.string({maxLength: 24, unit: "binary"}),
      fc.jsonValue({maxDepth: 3, stringUnit: "binary"}),
      {maxKeys: 16},
    );
    const payload = fc.record({
      body: fc.jsonValue({maxDepth: 2, stringUnit: "binary"}),
      extra,
      messageType: fc.jsonValue({maxDepth: 2, stringUnit: "binary"}),
      recipient: fc.oneof(
        fc.constant("broadcast"),
        fc.constant("reader"),
        fc.jsonValue({maxDepth: 2, stringUnit: "binary"}),
      ),
    });

    try {
      fc.assert(
        fc.property(payload, ({body, extra: unknownFields, messageType, recipient}) => {
          try {
            const message = store.sendMessage({
              ...unknownFields,
              body,
              message_type: messageType,
              project_id: "message-fuzz",
              recipient,
              sender_agent_id: "sender",
            });
            expect(JSON.stringify(message).length).toBeLessThan(65_536);
            expect(store.getMessage("message-fuzz", message.message_id, "sender"))
              .toMatchObject({message_id: message.message_id});
          } catch (error: unknown) {
            expectDomainError(error);
          }
        }),
        {endOnFailure: true, numRuns: runs(400), seed: 0x10_02_08},
      );
      expect(store.integrityCheck()).toBe("ok");
    } finally {
      store.close();
    }
  });
});
