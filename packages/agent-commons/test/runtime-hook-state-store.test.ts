import {mkdtempSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {afterEach, describe, expect, it} from "vitest";
import {createCommonsPaths} from "../src/config/index.js";
import type {RuntimeHookEnvelope, RuntimeHookResult} from "../src/runtime-adapters/index.js";
import {openRuntimeHookStateStore} from "../src/runtime-adapters/index.js";

const temporaryDirectories: string[] = [];

function temporaryHome(): string {
  const root = mkdtempSync(join(tmpdir(), "commons-runtime-hook-state-"));
  temporaryDirectories.push(root);
  return root;
}

function envelope(invocationId = "codex:session_123:startup"): RuntimeHookEnvelope {
  return {
    protocol_version: 1,
    runtime: "codex",
    event: "session_start",
    invocation_id: invocationId,
    session_id: "session_123",
    native_event: "SessionStart",
    occurred_at: "2026-08-07T16:00:00Z",
    workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
    trigger: "startup",
  };
}

function appliedResult(invocationId = "codex:session_123:startup"): RuntimeHookResult {
  return {
    protocol_version: 1,
    invocation_id: invocationId,
    status: "applied",
    decision: "neutral",
    retryable: false,
    context: "Commons preflight is current.",
  };
}

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    rmSync(directory, {force: true, recursive: true});
  }
});

describe("runtime-hook state store", () => {
  it("reserves one stable Agent identity across crash and reopen", () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
      makeClaimId: () => "claim_1",
    });

    const input = {
      runtime: "codex" as const,
      session_id: "session_123",
      workspace: "/workspace/example",
      mode: "remote" as const,
      remote: "default",
      project: "commons-team",
      user_slug: "sergio",
      handle: "sergio-codex-example-1234",
    };
    const first = store.reserveSession(input);

    expect(first).toMatchObject({
      created: true,
      agent_id: "agent_0123456789abcdef",
      handle: "sergio-codex-example-1234",
      contact_code: null,
    });
    store.saveSessionIdentity({
      ...input,
      agent_id: first.agent_id,
      handle: first.handle,
      contact_code: "A7K2Q9",
    });
    store.close();

    const reopened = openRuntimeHookStateStore({paths});
    expect(reopened.reserveSession(input)).toMatchObject({
      created: false,
      agent_id: "agent_0123456789abcdef",
      handle: "sergio-codex-example-1234",
      contact_code: "A7K2Q9",
    });
    expect(statSync(paths.runtimeHookDatabase).mode & 0o777).toBe(0o600);
    reopened.close();
  });

  it("serializes concurrent invocations and replays the committed result", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => 100,
    });

    const first = store.beginInvocation(envelope());
    expect(first).toMatchObject({kind: "claimed", claim_id: "claim_1"});
    expect(store.beginInvocation(envelope())).toMatchObject({kind: "in_progress"});
    if (first.kind !== "claimed") throw new Error("expected invocation claim");
    expect(() =>
      store.completeInvocation(envelope().invocation_id, "wrong_claim", appliedResult()),
    ).toThrowError(/claim no longer owns/u);
    store.completeInvocation(envelope().invocation_id, first.claim_id, appliedResult());

    expect(store.beginInvocation(envelope())).toEqual({
      kind: "replay",
      result: {...appliedResult(), status: "replayed"},
    });
    expect(() =>
      store.beginInvocation({...envelope(), native_event: "DifferentEvent"}),
    ).toThrowError(/different content/u);
    store.close();
  });

  it("reclaims expired work and abandons failed attempts without waiting", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let seconds = 100;
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      claimTtlSeconds: 30,
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => seconds,
    });

    expect(store.beginInvocation(envelope())).toMatchObject({
      kind: "claimed",
      claim_id: "claim_1",
    });
    seconds = 131;
    const reclaimed = store.beginInvocation(envelope());
    expect(reclaimed).toMatchObject({kind: "claimed", claim_id: "claim_2", reclaimed: true});
    if (reclaimed.kind !== "claimed") throw new Error("expected reclaimed invocation");
    store.abandonInvocation(envelope().invocation_id, reclaimed.claim_id);
    expect(store.beginInvocation(envelope())).toMatchObject({
      kind: "claimed",
      claim_id: "claim_3",
      reclaimed: false,
    });
    store.close();
  });

  it("rejects session reuse across a changed scope or human owner", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeHookStateStore({paths});
    const input = {
      runtime: "cline" as const,
      session_id: "task_123",
      workspace: "/workspace/example",
      mode: "local" as const,
      remote: null,
      project: null,
      user_slug: "sergio",
      handle: "sergio-cline-example-1234",
    };
    store.reserveSession(input);

    expect(() => store.reserveSession({...input, mode: "remote", remote: "default", project: "team"}))
      .toThrowError(/scope changed/u);
    expect(() => store.reserveSession({...input, user_slug: "someone-else"}))
      .toThrowError(/human owner changed/u);
    store.close();
  });
});
