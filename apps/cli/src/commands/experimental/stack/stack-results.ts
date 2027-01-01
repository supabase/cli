import { Schema } from "effect";

export const StackEndpoints = Schema.Record(
  Schema.String,
  Schema.Struct({
    protocol: Schema.Literals(["tcp", "http"]),
    address: Schema.String,
    port: Schema.Finite,
    url: Schema.String,
  }),
);

const service = {
  id: Schema.String,
  service: Schema.String,
  state: Schema.String,
  lifecycle: Schema.NullOr(Schema.String),
  health: Schema.NullOr(Schema.String),
};

export const StackStatusResult = Schema.Union([
  Schema.Struct({
    linked_project: Schema.optionalKey(Schema.NullOr(Schema.Record(Schema.String, Schema.String))),
    identity: Schema.Struct({
      id: Schema.String,
      name: Schema.String,
      project_root: Schema.String,
      branch_context: Schema.String,
    }),
    runtime: Schema.String,
    owner: Schema.String,
    listen_address: Schema.NullOr(Schema.String),
    lifecycle: Schema.NullOr(Schema.String),
    readiness: Schema.String,
    composition: Schema.Struct({
      members: Schema.Array(
        Schema.Struct({
          id: Schema.String,
          service: Schema.String,
          activation: Schema.String,
          state: service.state,
          lifecycle: service.lifecycle,
          health: service.health,
        }),
      ),
    }),
    services: Schema.Array(
      Schema.Struct({
        ...service,
        endpoints: StackEndpoints,
        error: Schema.optionalKey(Schema.String),
      }),
    ),
    endpoints: StackEndpoints,
    config_drift: Schema.Struct({
      status: Schema.String,
      message: Schema.String,
      paths: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    env: Schema.Record(Schema.String, Schema.String),
    message: Schema.String,
  }),
  // --env returns the bare connection map, without a message or linked project.
  Schema.Record(Schema.String, Schema.String),
]);
