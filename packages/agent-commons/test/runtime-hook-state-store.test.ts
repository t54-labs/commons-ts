import Database from "better-sqlite3";
import {mkdtempSync, mkdirSync, rmSync, statSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";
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
  it("migrates the private version 1 state database before accepting leases", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    mkdirSync(dirname(paths.runtimeHookDatabase), {recursive: true});
    const legacy = new Database(paths.runtimeHookDatabase);
    legacy.exec(`
      CREATE TABLE runtime_hook_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO runtime_hook_meta(key, value) VALUES('schema_version', '1');
    `);
    legacy.close();

    const store = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    expect(store.schemaVersion()).toBe(3);
    const reservation = store.reserveSession({
      runtime: "codex",
      session_id: "session_legacy",
      workspace: "/workspace/example",
      mode: "local",
      remote: null,
      project: null,
      user_slug: "sergio",
      handle: "sergio-codex-example-legacy",
    });
    expect(store.saveSessionLease({
      ...reservation,
      resource_id: "path:local/example/src/index.ts",
      lease_id: "lease_legacy",
      mode: "write",
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 1,
      expires_at: 1_786_124_000,
    })).toMatchObject({lease_id: "lease_legacy", fencing_epoch: 1});
    store.close();
  });

  it("migrates version 2 sessions into an active lifecycle state", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    mkdirSync(dirname(paths.runtimeHookDatabase), {recursive: true});
    const legacy = new Database(paths.runtimeHookDatabase);
    legacy.exec(`
      CREATE TABLE runtime_hook_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      INSERT INTO runtime_hook_meta(key, value) VALUES('schema_version', '2');
      CREATE TABLE runtime_sessions (
        runtime TEXT NOT NULL,
        session_id TEXT NOT NULL,
        workspace TEXT NOT NULL,
        mode TEXT NOT NULL,
        remote_name TEXT,
        project_id TEXT,
        user_slug TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        handle TEXT NOT NULL,
        contact_code TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        PRIMARY KEY(runtime, session_id, workspace)
      );
      INSERT INTO runtime_sessions(
        runtime, session_id, workspace, mode, remote_name, project_id,
        user_slug, agent_id, handle, contact_code, created_at, updated_at
      ) VALUES(
        'codex', 'session_v2', '/workspace/example', 'remote', 'default',
        'commons-team', 'sergio', 'agent_0123456789abcdef',
        'sergio-codex-example-v2', 'A7K2Q9',
        '2026-08-07T16:00:00Z', '2026-08-07T16:00:00Z'
      );
    `);
    legacy.close();

    const store = openRuntimeHookStateStore({paths});
    expect(store.schemaVersion()).toBe(3);
    const key = {
      runtime: "codex" as const,
      session_id: "session_v2",
      workspace: "/workspace/example",
    };
    expect(store.sessionLifecycleState(key)).toBe("active");
    expect(store.beginSessionCleanup(key)).toBe("cleaning");
    expect(store.sessionLifecycleState(key)).toBe("cleaning");
    expect(() => store.saveSessionLease({
      ...key,
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_after_cleanup",
      mode: "write",
      holder_agent_id: "agent_0123456789abcdef",
      fencing_epoch: 1,
      expires_at: 1_786_124_000,
    })).toThrowError(/not active/u);
    store.completeSessionCleanup(key);
    expect(store.sessionLifecycleState(key)).toBe("closed");
    store.close();
  });

  it("does not start cleanup while a live pre-tool invocation is processing", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
      makeClaimId: () => "claim_tool",
      nowSeconds: () => 100,
    });
    const key = {
      runtime: "codex" as const,
      session_id: "session_123",
      workspace: "/workspace/example",
    };
    store.reserveSession({
      ...key,
      mode: "remote",
      remote: "default",
      project: "commons-team",
      user_slug: "sergio",
      handle: "sergio-codex-example-1234",
    });
    const tool = {
      ...envelope("codex:session_123:tool_123:before"),
      event: "tool_before" as const,
      native_event: "PreToolUse",
      tool: {name: "Write", call_id: "tool_123", input: {file_path: "src/index.ts"}},
    };
    const claim = store.beginInvocation(tool);
    if (claim.kind !== "claimed") throw new Error("expected tool invocation claim");

    expect(() => store.beginSessionCleanup(key)).toThrowError(/operation is still running/u);
    expect(store.sessionLifecycleState(key)).toBe("active");
    store.abandonInvocation(tool.invocation_id, claim.claim_id);
    expect(store.beginSessionCleanup(key)).toBe("cleaning");
    store.close();
  });

  it("reactivates a fully cleaned shared runtime session but never interrupts cleanup", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const key = {
      runtime: "cline" as const,
      session_id: "session_resume",
      workspace: "/workspace/example",
    };
    const reservation = store.reserveSession({
      ...key,
      mode: "remote",
      remote: "default",
      project: "commons-team",
      user_slug: "sergio",
      handle: "sergio-codex-example-resume",
    });

    expect(store.beginSessionCleanup(key)).toBe("cleaning");
    expect(() => store.resumeSession(key)).toThrowError(/cleanup is still in progress/u);
    expect(store.completeSessionCleanup(key)).toBe("closed");
    expect(store.resumeSession(key)).toBe("active");
    expect(store.reserveSession({
      ...key,
      mode: "remote",
      remote: "default",
      project: "commons-team",
      user_slug: "sergio",
      handle: "sergio-codex-example-resume",
    })).toMatchObject({
      agent_id: reservation.agent_id,
      lifecycle_state: "active",
      created: false,
    });
    store.close();
  });

  it("reruns Codex resume preflight without rearming an indistinguishable end", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => 100,
    });
    const key = {
      runtime: "codex" as const,
      session_id: "session_123",
      workspace: "/workspace/example",
    };
    store.reserveSession({
      ...key,
      mode: "remote",
      remote: "default",
      project: "commons-team",
      user_slug: "sergio",
      handle: "sergio-codex-example-1234",
    });
    const ended = {
      ...envelope("codex:session_123:end"),
      event: "session_end" as const,
      native_event: "SessionEnd",
      trigger: "other" as const,
    };
    const resumed = {
      ...envelope("codex:session_123:resume"),
      event: "session_resume" as const,
      trigger: "resume" as const,
    };

    const firstResume = store.beginInvocation(resumed);
    if (firstResume.kind !== "claimed") throw new Error("expected resume claim");
    const resumeResult = appliedResult(resumed.invocation_id);
    store.completeInvocation(
      resumed.invocation_id,
      firstResume.claim_id,
      resumeResult,
      {nextTurnNotificationCount: 2},
    );
    const secondResume = store.beginInvocation(resumed);
    expect(secondResume).toMatchObject({
      kind: "claimed",
      reclaimed: true,
      previous_attention: {notification_count: 2},
    });
    if (secondResume.kind !== "claimed") throw new Error("expected reclaimed resume claim");
    store.abandonInvocation(resumed.invocation_id, secondResume.claim_id);
    const thirdResume = store.beginInvocation(resumed);
    expect(thirdResume).toMatchObject({
      kind: "claimed",
      reclaimed: true,
      previous_attention: {notification_count: 2},
    });
    if (thirdResume.kind !== "claimed") throw new Error("expected restored resume claim");
    store.completeInvocation(
      resumed.invocation_id,
      thirdResume.claim_id,
      resumeResult,
      {nextTurnNotificationCount: 2},
    );

    const firstEnd = store.beginInvocation(ended);
    if (firstEnd.kind !== "claimed") throw new Error("expected end claim");
    store.completeInvocation(
      ended.invocation_id,
      firstEnd.claim_id,
      appliedResult(ended.invocation_id),
    );
    expect(store.beginInvocation(ended)).toMatchObject({kind: "replay"});

    store.beginSessionCleanup(key);
    store.completeSessionCleanup(key);
    expect(store.beginInvocation(resumed)).toMatchObject({
      kind: "claimed",
      reclaimed: true,
      previous_attention: {notification_count: 2},
    });
    expect(store.beginInvocation(ended)).toMatchObject({kind: "replay"});
    store.close();
  });

  it("does not recover cleanup while its terminal invocation still has a live claim", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let seconds = 100;
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      claimTtlSeconds: 5,
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => seconds,
    });
    const key = {
      runtime: "codex" as const,
      session_id: "session_123",
      workspace: "/workspace/example",
    };
    store.reserveSession({
      ...key,
      mode: "local",
      remote: null,
      project: null,
      user_slug: "sergio",
      handle: "sergio-codex-example-1234",
    });
    const ended = {
      ...envelope("codex:session_123:end-live"),
      event: "session_end" as const,
      native_event: "SessionEnd",
      trigger: "other" as const,
    };
    const resumed = {
      ...envelope("codex:session_123:resume-after-timeout"),
      event: "session_resume" as const,
      trigger: "resume" as const,
    };
    expect(store.beginInvocation(ended)).toMatchObject({kind: "claimed"});
    expect(store.beginSessionCleanup(key)).toBe("cleaning");
    expect(store.beginInvocation(resumed)).toEqual({kind: "in_progress", claim_expires_at: 105});

    seconds = 106;
    expect(store.beginInvocation(resumed)).toMatchObject({kind: "claimed"});
    store.close();
  });

  it("recovers invocation-scoped attention after a fresh-decision process crashes", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let seconds = 100;
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      claimTtlSeconds: 5,
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => seconds,
    });
    const resumed = {
      ...envelope("codex:session_123:resume-crash"),
      event: "session_resume" as const,
      trigger: "resume" as const,
    };
    const initial = store.beginInvocation(resumed);
    if (initial.kind !== "claimed") throw new Error("expected initial resume claim");
    store.completeInvocation(
      resumed.invocation_id,
      initial.claim_id,
      appliedResult(resumed.invocation_id),
      {nextTurnNotificationCount: 3},
    );
    expect(store.beginInvocation(resumed)).toMatchObject({
      kind: "claimed",
      claim_id: "claim_2",
      previous_attention: {notification_count: 3},
    });

    seconds = 106;
    const recovered = store.beginInvocation(resumed);
    expect(recovered).toMatchObject({
      kind: "claimed",
      claim_id: "claim_3",
      reclaimed: true,
      previous_attention: {notification_count: 3},
    });
    if (recovered.kind !== "claimed") throw new Error("expected recovered resume claim");
    store.abandonInvocation(resumed.invocation_id, recovered.claim_id);
    seconds = 161;
    expect(store.beginInvocation(resumed)).toEqual({
      kind: "claimed",
      claim_id: "claim_4",
      claim_expires_at: 166,
      reclaimed: true,
    });
    store.close();
  });

  it("keeps attention metadata outside the rollback-compatible V1 result JSON", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const resumed = {
      ...envelope("codex:session_123:resume-legacy-result"),
      event: "session_resume" as const,
      trigger: "resume" as const,
    };
    const store = openRuntimeHookStateStore({paths, nowSeconds: () => 100});
    const claim = store.beginInvocation(resumed);
    if (claim.kind !== "claimed") throw new Error("expected resume claim");
    const legacyResult = appliedResult(resumed.invocation_id);
    store.completeInvocation(
      resumed.invocation_id,
      claim.claim_id,
      legacyResult,
      {nextTurnNotificationCount: 2},
    );
    store.close();

    const database = new Database(paths.runtimeHookDatabase, {readonly: true});
    const resultJson = database
      .prepare("SELECT result_json FROM runtime_hook_invocations WHERE invocation_id = ?")
      .pluck()
      .get(resumed.invocation_id) as string;
    expect(JSON.parse(resultJson)).toEqual(legacyResult);
    expect(Object.keys(JSON.parse(resultJson) as Record<string, unknown>).sort()).toEqual([
      "context",
      "decision",
      "invocation_id",
      "protocol_version",
      "retryable",
      "status",
    ]);
    expect(database.prepare(
      "SELECT notification_count, replay_until FROM runtime_hook_attention_replays WHERE invocation_id = ?",
    ).get(resumed.invocation_id)).toEqual({notification_count: 2, replay_until: 160});
    expect(database.prepare(
      "SELECT value FROM runtime_hook_meta WHERE key = 'schema_version'",
    ).pluck().get()).toBe("3");
    database.close();

    const reopened = openRuntimeHookStateStore({paths, nowSeconds: () => 110});
    const replayClaim = reopened.beginInvocation(resumed);
    expect(replayClaim).toMatchObject({
      kind: "claimed",
      previous_attention: {notification_count: 2},
    });
    if (replayClaim.kind !== "claimed") throw new Error("expected replay claim");
    reopened.abandonInvocation(resumed.invocation_id, replayClaim.claim_id);
    reopened.close();

    const legacyWriter = new Database(paths.runtimeHookDatabase);
    legacyWriter.prepare(
      "UPDATE runtime_hook_invocations SET result_json = ?, updated_at = ? WHERE invocation_id = ?",
    ).run(
      JSON.stringify({...legacyResult, context: "Legacy runtime revalidated this result."}),
      "2026-08-08T11:00:00Z",
      resumed.invocation_id,
    );
    legacyWriter.close();
    const afterLegacyWrite = openRuntimeHookStateStore({paths, nowSeconds: () => 111});
    expect(afterLegacyWrite.beginInvocation(resumed)).toEqual({
      kind: "claimed",
      claim_id: expect.any(String),
      claim_expires_at: 171,
      reclaimed: true,
    });
    afterLegacyWrite.close();
  });

  it("reruns indistinguishable compact starts while replaying ordinary startup retries", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => 100,
    });
    store.reserveSession({
      runtime: "codex",
      session_id: "session_123",
      workspace: "/workspace/example",
      mode: "local",
      remote: null,
      project: null,
      user_slug: "sergio",
      handle: "sergio-codex-example-1234",
    });
    const startup = envelope("codex:session_123:startup");
    const startupClaim = store.beginInvocation(startup);
    if (startupClaim.kind !== "claimed") throw new Error("expected startup claim");
    store.completeInvocation(
      startup.invocation_id,
      startupClaim.claim_id,
      appliedResult(startup.invocation_id),
    );
    expect(store.beginInvocation(startup)).toMatchObject({kind: "replay"});

    const compact = {...startup, invocation_id: "codex:session_123:compact", trigger: "compact" as const};
    const compactClaim = store.beginInvocation(compact);
    if (compactClaim.kind !== "claimed") throw new Error("expected compact claim");
    store.completeInvocation(
      compact.invocation_id,
      compactClaim.claim_id,
      appliedResult(compact.invocation_id),
      {nextTurnNotificationCount: 1},
    );
    expect(store.beginInvocation(compact)).toMatchObject({
      kind: "claimed",
      reclaimed: true,
      previous_attention: {notification_count: 1},
    });
    store.close();
  });

  it("reclaims neutral guarded and compact results even before a session is reserved", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let nextClaim = 0;
    const store = openRuntimeHookStateStore({
      paths,
      makeClaimId: () => `claim_${String(++nextClaim)}`,
      nowSeconds: () => 100,
    });
    const tool: RuntimeHookEnvelope = {
      protocol_version: 1,
      runtime: "codex",
      event: "tool_before",
      invocation_id: "codex:session_123:tool-before-disabled",
      session_id: "session_123",
      native_event: "PreToolUse",
      occurred_at: "2026-08-07T16:00:00Z",
      workspace: {cwd: "/workspace/example", roots: ["/workspace/example"]},
      turn_id: "turn_1",
      tool: {name: "Bash", call_id: "tool_1", input: {command: "git push origin main"}},
    };
    const toolClaim = store.beginInvocation(tool);
    if (toolClaim.kind !== "claimed") throw new Error("expected tool claim");
    store.completeInvocation(
      tool.invocation_id,
      toolClaim.claim_id,
      appliedResult(tool.invocation_id),
    );
    const reclaimedTool = store.beginInvocation(tool);
    expect(reclaimedTool).toMatchObject({kind: "claimed", reclaimed: true});
    if (reclaimedTool.kind !== "claimed") throw new Error("expected reclaimed tool claim");
    store.abandonInvocation(tool.invocation_id, reclaimedTool.claim_id);

    const compact: RuntimeHookEnvelope = {
      ...envelope("codex:session_123:compact-disabled"),
      trigger: "compact",
    };
    const compactClaim = store.beginInvocation(compact);
    if (compactClaim.kind !== "claimed") throw new Error("expected compact claim");
    store.completeInvocation(
      compact.invocation_id,
      compactClaim.claim_id,
      appliedResult(compact.invocation_id),
    );
    expect(store.beginInvocation(compact)).toMatchObject({kind: "claimed", reclaimed: true});
    store.close();
  });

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

  it("persists fenced session leases across crash and removes only the expected grant", () => {
    const home = temporaryHome();
    const paths = createCommonsPaths({COMMONS_HOME: home});
    const store = openRuntimeHookStateStore({
      paths,
      makeAgentId: () => "agent_0123456789abcdef",
    });
    const session = {
      runtime: "codex" as const,
      session_id: "session_123",
      workspace: "/workspace/example",
    };
    const reservation = store.reserveSession({
      ...session,
      mode: "remote",
      remote: "default",
      project: "commons-team",
      user_slug: "sergio",
      handle: "sergio-codex-example-1234",
    });

    expect(store.saveSessionLease({
      ...session,
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_0123456789abcdef",
      mode: "write",
      holder_agent_id: reservation.agent_id,
      fencing_epoch: 7,
      expires_at: 1_786_124_000,
    })).toMatchObject({
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_0123456789abcdef",
      fencing_epoch: 7,
    });
    expect(() => store.saveSessionLease({
      ...session,
      resource_id: "path:commons-team/example/src/other.ts",
      lease_id: "lease_ffffffffffffffff",
      mode: "write",
      holder_agent_id: "agent_wrong",
      fencing_epoch: 1,
      expires_at: 1_786_124_000,
    })).toThrowError(/does not own/u);
    store.close();

    const reopened = openRuntimeHookStateStore({paths});
    expect(reopened.listSessionLeases(session)).toEqual([
      expect.objectContaining({
        resource_id: "path:commons-team/example/src/index.ts",
        lease_id: "lease_0123456789abcdef",
        holder_agent_id: reservation.agent_id,
        fencing_epoch: 7,
      }),
    ]);
    expect(() => reopened.deleteSessionLease({
      ...session,
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_0123456789abcdef",
      fencing_epoch: 6,
    })).toThrowError(/no longer matches/u);
    reopened.deleteSessionLease({
      ...session,
      resource_id: "path:commons-team/example/src/index.ts",
      lease_id: "lease_0123456789abcdef",
      fencing_epoch: 7,
    });
    expect(reopened.listSessionLeases(session)).toEqual([]);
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

  it("treats observation time as non-semantic during native hook replay", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    const store = openRuntimeHookStateStore({
      paths,
      makeClaimId: () => "claim_time",
    });
    const firstEnvelope = envelope("codex:session_123:stable-native-event");
    const claim = store.beginInvocation(firstEnvelope);
    if (claim.kind !== "claimed") throw new Error("expected invocation claim");
    const result = appliedResult(firstEnvelope.invocation_id);
    store.completeInvocation(firstEnvelope.invocation_id, claim.claim_id, result);

    expect(store.beginInvocation({
      ...firstEnvelope,
      occurred_at: "2026-08-07T16:01:00Z",
    })).toEqual({kind: "replay", result: {...result, status: "replayed"}});
    store.close();
  });

  it("renews an active invocation claim without reviving a stolen claim", () => {
    const paths = createCommonsPaths({COMMONS_HOME: temporaryHome()});
    let seconds = 100;
    const store = openRuntimeHookStateStore({
      paths,
      claimTtlSeconds: 30,
      makeClaimId: () => "claim_1",
      nowSeconds: () => seconds,
    });
    const claimed = store.beginInvocation(envelope());
    if (claimed.kind !== "claimed") throw new Error("expected invocation claim");

    seconds = 120;
    expect(store.renewInvocationClaim(envelope().invocation_id, claimed.claim_id)).toBe(150);
    seconds = 131;
    expect(store.beginInvocation(envelope())).toMatchObject({
      kind: "in_progress",
      claim_expires_at: 150,
    });
    expect(() =>
      store.renewInvocationClaim(envelope().invocation_id, "claim_stolen"),
    ).toThrowError(/claim no longer owns/u);
    seconds = 151;
    expect(() =>
      store.renewInvocationClaim(envelope().invocation_id, claimed.claim_id),
    ).toThrowError(/claim no longer owns/u);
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
    expect(() => store.reserveSession({...input, workspace: "/workspace/other"}))
      .toThrowError(/workspace changed/u);
    store.close();
  });
});
