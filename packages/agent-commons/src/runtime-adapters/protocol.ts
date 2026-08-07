import Type from "typebox";
import Schema from "typebox/schema";
import {CommonsError} from "../contracts/index.js";

const RuntimeSchema = Type.Union([
  Type.Literal("codex"),
  Type.Literal("claude-code"),
  Type.Literal("cline"),
]);

const RuntimeHookEventNameSchema = Type.Union([
  Type.Literal("session_start"),
  Type.Literal("session_resume"),
  Type.Literal("prompt_submit"),
  Type.Literal("tool_before"),
  Type.Literal("tool_after"),
  Type.Literal("context_compact_before"),
  Type.Literal("context_compact_after"),
  Type.Literal("turn_stop"),
  Type.Literal("task_complete"),
  Type.Literal("task_cancel"),
  Type.Literal("runtime_crash"),
  Type.Literal("session_end"),
]);

const RuntimeHookTriggerSchema = Type.Union([
  Type.Literal("startup"),
  Type.Literal("resume"),
  Type.Literal("clear"),
  Type.Literal("compact"),
  Type.Literal("fork"),
  Type.Literal("manual"),
  Type.Literal("auto"),
  Type.Literal("shutdown"),
  Type.Literal("other"),
]);

const IdentifierSchema = Type.String({minLength: 1, maxLength: 512});
const InvocationIdSchema = Type.String({
  minLength: 1,
  maxLength: 256,
  pattern: "^[A-Za-z0-9._:-]+$",
});
const Rfc3339UtcSchema = Type.String({
  pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]+)?Z$",
});

const RuntimeHookWorkspaceSchema = Type.Object(
  {
    cwd: Type.String({minLength: 1, maxLength: 4_096}),
    roots: Type.Array(Type.String({minLength: 1, maxLength: 4_096}), {
      maxItems: 32,
      minItems: 1,
      uniqueItems: true,
    }),
  },
  {additionalProperties: false},
);

const RuntimeHookToolSchema = Type.Object(
  {
    name: Type.String({minLength: 1, maxLength: 256}),
    call_id: Type.Optional(IdentifierSchema),
    input: Type.Object({}, {additionalProperties: true}),
    outcome: Type.Optional(
      Type.Union([
        Type.Literal("succeeded"),
        Type.Literal("failed"),
        Type.Literal("unknown"),
      ]),
    ),
    duration_ms: Type.Optional(Type.Integer({minimum: 0, maximum: 86_400_000})),
  },
  {additionalProperties: false},
);

export const RuntimeHookEnvelopeSchema = Type.Object(
  {
    protocol_version: Type.Literal(1),
    runtime: RuntimeSchema,
    event: RuntimeHookEventNameSchema,
    invocation_id: InvocationIdSchema,
    session_id: IdentifierSchema,
    turn_id: Type.Optional(IdentifierSchema),
    task_id: Type.Optional(IdentifierSchema),
    native_event: Type.String({minLength: 1, maxLength: 128}),
    occurred_at: Rfc3339UtcSchema,
    workspace: RuntimeHookWorkspaceSchema,
    trigger: Type.Optional(RuntimeHookTriggerSchema),
    tool: Type.Optional(RuntimeHookToolSchema),
  },
  {additionalProperties: false},
);

const RuntimeHookIdentitySchema = Type.Object(
  {
    agent_id: IdentifierSchema,
    handle: Type.Union([Type.String({minLength: 1, maxLength: 128}), Type.Null()]),
    contact_code: Type.Union([Type.String({minLength: 1, maxLength: 32}), Type.Null()]),
  },
  {additionalProperties: false},
);

const RuntimeHookResourceSchema = Type.Object(
  {
    resource_id: Type.String({minLength: 1, maxLength: 1_024}),
    lease_id: Type.Optional(IdentifierSchema),
    fencing_epoch: Type.Optional(Type.Integer({minimum: 1})),
  },
  {additionalProperties: false},
);

export const RuntimeHookResultSchema = Type.Object(
  {
    protocol_version: Type.Literal(1),
    invocation_id: InvocationIdSchema,
    status: Type.Union([
      Type.Literal("applied"),
      Type.Literal("replayed"),
      Type.Literal("ignored"),
      Type.Literal("needs_user"),
      Type.Literal("blocked"),
      Type.Literal("failed"),
    ]),
    decision: Type.Union([Type.Literal("neutral"), Type.Literal("deny")]),
    retryable: Type.Boolean(),
    context: Type.Optional(Type.String({maxLength: 8_192})),
    reason_code: Type.Optional(Type.String({minLength: 1, maxLength: 128})),
    reason: Type.Optional(Type.String({minLength: 1, maxLength: 2_048})),
    identity: Type.Optional(RuntimeHookIdentitySchema),
    resource: Type.Optional(RuntimeHookResourceSchema),
  },
  {additionalProperties: false},
);

export const RuntimeHookEnvelopeValidator = Schema.Compile(RuntimeHookEnvelopeSchema);
export const RuntimeHookResultValidator = Schema.Compile(RuntimeHookResultSchema);

export type RuntimeHookEnvelope = Type.Static<typeof RuntimeHookEnvelopeSchema>;
export type RuntimeHookEventName = Type.Static<typeof RuntimeHookEventNameSchema>;
export type RuntimeHookResult = Type.Static<typeof RuntimeHookResultSchema>;

const toolEvents = new Set<RuntimeHookEventName>(["tool_before", "tool_after"]);
const maximumToolInputBytes = 32_768;

function semanticError(message: string, event: RuntimeHookEventName): never {
  throw new CommonsError(message, {
    code: "runtime_hook_invalid",
    details: {event},
    remediation: "Update the Commons runtime adapter and retry the hook invocation.",
  });
}

export function parseRuntimeHookEnvelope(value: unknown): RuntimeHookEnvelope {
  if (!RuntimeHookEnvelopeValidator.Check(value)) {
    throw new CommonsError("invalid Commons runtime-hook envelope", {
      code: "runtime_hook_invalid",
      remediation:
        "Send a protocol_version 1 envelope generated by a supported Commons runtime adapter.",
    });
  }

  if (toolEvents.has(value.event) && value.tool === undefined) {
    semanticError(`${value.event} requires tool metadata`, value.event);
  }
  if (!toolEvents.has(value.event) && value.tool !== undefined) {
    semanticError(`${value.event} must not include tool metadata`, value.event);
  }
  if (value.event === "tool_after" && value.tool?.outcome === undefined) {
    semanticError("tool_after requires a tool outcome", value.event);
  }
  if (
    value.event === "tool_before"
    && (value.tool?.outcome !== undefined || value.tool?.duration_ms !== undefined)
  ) {
    semanticError("tool_before must not include a tool outcome", value.event);
  }
  if (
    (value.event === "session_start" || value.event === "session_resume")
    && value.trigger === undefined
  ) {
    semanticError(`${value.event} requires a lifecycle trigger`, value.event);
  }
  if (value.tool !== undefined) {
    let bytes: number;
    try {
      bytes = Buffer.byteLength(JSON.stringify(value.tool.input), "utf8");
    } catch {
      semanticError("tool input is not serializable JSON", value.event);
    }
    if (bytes > maximumToolInputBytes) {
      semanticError("tool input exceeds the 32768-byte runtime-hook limit", value.event);
    }
  }
  return value;
}

export function parseRuntimeHookResult(value: unknown): RuntimeHookResult {
  if (!RuntimeHookResultValidator.Check(value)) {
    throw new CommonsError("invalid Commons runtime-hook result", {
      code: "runtime_hook_result_invalid",
      remediation: "Update the Commons runtime adapter and retry the hook invocation.",
    });
  }
  if (
    value.decision === "deny"
    && (value.reason_code === undefined || value.reason === undefined)
  ) {
    throw new CommonsError("denied runtime-hook result requires a reason code and reason", {
      code: "runtime_hook_result_invalid",
      details: {decision: value.decision, status: value.status},
      remediation: "Return a stable reason_code and bounded human-readable reason.",
    });
  }
  return value;
}
