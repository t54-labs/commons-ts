import Type from "typebox";

export const RelayObjectBodySchema = Type.Object({}, {additionalProperties: true});

export const RelayProjectQuerySchema = Type.Object(
  {project_id: Type.Optional(Type.String())},
  {additionalProperties: true},
);
