import { Effect, Schema } from "effect";
import { secret } from "../resolve/env.ts";
import { stringEnum } from "./schema.ts";

const tags = ["edge-functions"];
const defaultEdgeRuntime = {};
const defaultEnabled = true;
const defaultPolicy = "per_worker";
const defaultInspectorPort = 8083;
const defaultDenoVersion = 2;

export const edge_runtime = Schema.Struct({
  enabled: Schema.Boolean.annotate({
    default: defaultEnabled,
    description: "Enable the local Edge Runtime service.",
    tags,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultEnabled))),
  policy: stringEnum(["oneshot", "per_worker"], {
    default: defaultPolicy,
    description: "Configure the supported request policy.",
    tags,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultPolicy))),
  inspector_port: Schema.Finite.annotate({
    default: defaultInspectorPort,
    description: "Port to run the Edge Functions inspector on.",
    tags,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultInspectorPort))),
  deno_version: Schema.Finite.annotate({
    default: defaultDenoVersion,
    description: "The Deno major version to use.",
    tags,
  }).pipe(Schema.withDecodingDefaultKey(Effect.succeed(defaultDenoVersion))),
  secrets: Schema.optionalKey(
    Schema.Record(
      Schema.String,
      secret({
        description: "Secret value exposed to the edge runtime.",
        tags,
      }),
    ).annotate({
      description: "Secrets exposed to the edge runtime.",
      tags,
    }),
  ),
}).pipe(Schema.withDecodingDefaultKey(Effect.succeed({ ...defaultEdgeRuntime })));
