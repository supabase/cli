import { Effect, Schema } from "effect";
import { analytics } from "./analytics.ts";
import { api } from "./api.ts";
import { auth } from "./auth/index.ts";
import { db } from "./db.ts";
import { edge_runtime } from "./edge_runtime.ts";
import { experimental } from "./experimental.ts";
import { functions } from "./functions.ts";
import { inbucket } from "./inbucket.ts";
import { local } from "./local.ts";
import { withRecordValueDecodingDefault } from "./schema.ts";
import { toPublishedJsonSchemaDocument } from "./json-schema-document.ts";
import { realtime } from "./realtime.ts";
import { storage } from "./storage.ts";
import { studio } from "./studio.ts";
import { compute } from "./compute.ts";
import { CLI_CONFIG_SCHEMA_URL } from "../../../shared/schema-metadata.ts";

const projectId = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "A string used to distinguish different Supabase projects on the same host. Defaults to the working directory name when running `supabase init`.",
    tags: ["general"],
  }),
);

const remoteProjectId = Schema.String.annotate({
  default: "",
  description: "Remote project reference.",
  tags: ["general"],
}).pipe(Schema.withDecodingDefaultKey(Effect.succeed("")));

const baseCliConfigFields = {
  project_id: projectId,
  analytics,
  api,
  auth,
  db,
  edge_runtime,
  functions,
  local_smtp: inbucket,
  realtime,
  storage,
  studio,
  compute,
  experimental,
  local: Schema.optionalKey(local),
};

const remoteCliConfigBlock = Schema.Struct({
  project_id: remoteProjectId,
  analytics,
  api,
  auth,
  db,
  edge_runtime,
  functions,
  local_smtp: inbucket,
  realtime,
  storage,
  studio,
  compute,
  experimental,
}).pipe(withRecordValueDecodingDefault(Effect.succeed({})));

/**
 * Exported separately (not inlined into {@link CliConfigSchema}) so
 * `packages/config/src/io/lib/io.ts` can decode it on its own with
 * `disableChecks: true`. Only the merged effective config gets full
 * business-rule validation, never each remote block individually; decoding
 * this schema normally would apply those `.check()`s (embedded in
 * `auth`/`db`/etc.) to every remote regardless of selection, rejecting a valid
 * but unselected `[remotes.prod.auth.external.github] enabled = true` stub with
 * no secret.
 */
export const RemotesSchema = Schema.Record(Schema.String, remoteCliConfigBlock).annotate({
  default: {},
  description: "Remote branch-specific project configuration.",
  tags: ["general"],
});

export const CliConfigSchema = Schema.Struct({
  ...baseCliConfigFields,
  remotes: RemotesSchema.pipe(Schema.withDecodingDefault(Effect.succeed({}))),
});

const schemaPointerProperty = {
  type: "string",
  description:
    "The JSON Schema this file is validated against; editors use it for completion and validation.",
  examples: [CLI_CONFIG_SCHEMA_URL],
};

const isPropertyMap = Schema.is(Schema.Record(Schema.String, Schema.Unknown));

/** `allowTrailingCommas` keeps VS Code from flagging the trailing commas in generated `config.jsonc`. */
export function toCliConfigJsonSchema() {
  const { $schema, ...rest } = toPublishedJsonSchemaDocument(CliConfigSchema, {
    onExcessProperty: "error",
    acceptEnvReferences: true,
  });
  const properties = "properties" in rest ? rest.properties : undefined;
  return {
    $schema,
    allowTrailingCommas: true,
    ...rest,
    properties: {
      $schema: schemaPointerProperty,
      ...(isPropertyMap(properties) ? properties : {}),
    },
  };
}

export type CliConfig = typeof CliConfigSchema.Type;
export type CliConfigJson = typeof CliConfigSchema.Encoded;
