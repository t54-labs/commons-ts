import Type from "typebox";
import Schema from "typebox/schema";

const NullableNonEmptyString = Type.Union([Type.String({minLength: 1}), Type.Null()]);
const EventStreamId = Type.String({pattern: "^stream_[0-9a-f]{32}$"});
const EventHash = Type.String({pattern: "^[0-9a-f]{64}$"});

export const RelayEventSchema = Type.Object(
  {
    event_id: Type.Integer({minimum: 1, maximum: Number.MAX_SAFE_INTEGER}),
    project_id: NullableNonEmptyString,
    event_type: Type.String({minLength: 1}),
    actor_agent_id: NullableNonEmptyString,
    actor_handle: Type.Optional(NullableNonEmptyString),
    actor_runtime: Type.Optional(NullableNonEmptyString),
    resource_id: NullableNonEmptyString,
    payload: Type.Object({}, {additionalProperties: true}),
    stream_id: Type.Optional(EventStreamId),
    event_hash: Type.Optional(EventHash),
    created_at: Type.String({
      pattern: "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\\.[0-9]+)?Z$",
    }),
  },
  {additionalProperties: false},
);

export const RelayEventValidator = Schema.Compile(RelayEventSchema);

export type RelayEvent = Type.Static<typeof RelayEventSchema>;
