import Type from "typebox";

export const RelayObjectBodySchema = Type.Object({}, {additionalProperties: true});

const RelayLeaseModeSchema = Type.Union([
  Type.Literal("observe"),
  Type.Literal("read"),
  Type.Literal("write"),
  Type.Literal("exclusive"),
  Type.Literal("maintenance"),
]);

const RelayLeaseTtlSchema = Type.Union([Type.String({minLength: 1}), Type.Number()]);
const RelayLeaseTtlSecondsSchema = Type.Union([
  Type.Integer(),
  Type.String({pattern: "^[+-]?[0-9]+$"}),
]);
const RelayFencingEpochSchema = Type.Union([
  Type.Integer(),
  Type.String({pattern: "^[+-]?[0-9]+$"}),
]);

export const RelayLeaseAcquireBodySchema = Type.Object(
  {
    project_id: Type.Optional(Type.String({minLength: 1})),
    resource_id: Type.Optional(Type.String({minLength: 1})),
    holder_agent_id: Type.Optional(Type.String({minLength: 1})),
    mode: Type.Optional(RelayLeaseModeSchema),
    ttl: Type.Optional(RelayLeaseTtlSchema),
    ttl_seconds: Type.Optional(RelayLeaseTtlSecondsSchema),
    reason: Type.Optional(Type.Union([Type.String(), Type.Null()])),
  },
  {additionalProperties: false},
);

export const RelayLeaseRenewBodySchema = Type.Object(
  {
    project_id: Type.Optional(Type.String({minLength: 1})),
    holder_agent_id: Type.Optional(Type.String({minLength: 1})),
    fencing_epoch: Type.Optional(RelayFencingEpochSchema),
    ttl: Type.Optional(RelayLeaseTtlSchema),
    ttl_seconds: Type.Optional(RelayLeaseTtlSecondsSchema),
  },
  {additionalProperties: false},
);

export const RelayLeaseReleaseBodySchema = Type.Object(
  {
    project_id: Type.Optional(Type.String({minLength: 1})),
    holder_agent_id: Type.Optional(Type.String({minLength: 1})),
    fencing_epoch: Type.Optional(RelayFencingEpochSchema),
  },
  {additionalProperties: false},
);

export const RelayProjectQuerySchema = Type.Object(
  {project_id: Type.Optional(Type.String())},
  {additionalProperties: true},
);
