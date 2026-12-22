import type { ConfigChange } from "@supabase/config";
import { Result, Schema, SchemaParser } from "effect";
import type { ConfigPushServiceResult } from "./push/push.types.ts";
import { PUSH_RESOURCES } from "./push/push.plan.ts";
import type { ConfigPullChangeSkipReason } from "../../command-internal/config-pull-run.ts";

// Check the command shape without re-encoding structs: v3 preserves key order and optional fields.
function ordered(shape: Schema.ConstraintDecoder<unknown>) {
  const decode = SchemaParser.decodeUnknownResult(shape);
  return Schema.Record(Schema.String, Schema.Unknown).check(
    Schema.makeFilter((payload) => {
      const result = decode(payload);
      return Result.isFailure(result) ? result.failure : undefined;
    }),
  );
}

const strings = Schema.Array(Schema.String);
const paths = Schema.Array(strings);
const versioned = { schema_version: Schema.Literal(1), message: Schema.String };
const format = Schema.Literals(["toml", "json", "jsonc"]);
const problem = Schema.Struct({
  code: Schema.String,
  severity: Schema.Literals(["error", "warning"]),
  reason: Schema.String,
  key: Schema.optionalKey(Schema.String),
  path: Schema.optionalKey(Schema.String),
  remote: Schema.optionalKey(Schema.String),
  file: Schema.optionalKey(Schema.String),
  help: Schema.optionalKey(Schema.String),
  end_line: Schema.optionalKey(Schema.Int),
  end_column: Schema.optionalKey(Schema.Int),
  line: Schema.optionalKey(Schema.Int),
  column: Schema.optionalKey(Schema.Int),
});
const scope = Schema.Struct({ present: strings, missing: strings });
const comparison = {
  ...versioned,
  config_schema: Schema.String,
  target: Schema.Struct({
    project_ref: Schema.String,
    local_scope: Schema.String,
    branch: Schema.optionalKey(Schema.String),
  }),
  scope,
  masked: paths,
  unmanaged: paths,
};
const origin = Schema.Struct({
  source: Schema.Literals(["shell", "project_env"]),
  env_variable: Schema.String,
  file: Schema.optionalKey(Schema.String),
});
const changeClasses = {
  update: "update",
  remote_only: "remote_only",
  local_only: "local_only",
} satisfies { [K in ConfigChange["class"]]: K };
const change = {
  path: strings,
  class: Schema.Literals(Object.values(changeClasses)),
  declared: Schema.Boolean,
  local: Schema.Json,
  remote: Schema.Json,
  env_variables: Schema.optionalKey(strings),
  origin: Schema.optionalKey(origin),
};
const serviceStatuses = {
  updated: "updated",
  up_to_date: "up_to_date",
  disabled: "disabled",
  unavailable: "unavailable",
  not_pushable: "not_pushable",
} satisfies { [K in ConfigPushServiceResult["status"]]: K };
const pullSkipReasons = {
  env_reference: "env_reference",
  local_only: "local_only",
  remote_env_reference: "remote_env_reference",
  unwritable: "unwritable",
  would_invalidate: "would_invalidate",
  declined: "declined",
  dry_run: "dry_run",
} satisfies { [K in ConfigPullChangeSkipReason]: K };
const counts = {
  update: Schema.Int,
  remote_only: Schema.Int,
  local_only: Schema.Int,
  total: Schema.Int,
};

const conversion = {
  message: Schema.String,
  path: Schema.String,
  schema: Schema.String,
  moved_comments: Schema.Array(
    Schema.Struct({ line: Schema.Int, key: Schema.String, text: Schema.String }),
  ),
  warnings: strings,
};
const preview = {
  ...conversion,
  converted: Schema.Literal(false),
  dry_run: Schema.Literal(true),
  would_backup: Schema.String,
  content: Schema.String,
};
const converted = { ...conversion, converted: Schema.Literal(true), backup: Schema.String };
const toml = { target: Schema.Literal("toml"), path: Schema.Literal("supabase/config.toml") };
const jsonc = { path: Schema.Literal("supabase/config.jsonc"), min_cli_version: Schema.String };

export const configOutput = {
  convert: ordered(
    Schema.Union([
      Schema.Struct({ ...converted, ...toml }),
      Schema.Struct({ ...converted, ...jsonc, vscode_settings_updated: Schema.Boolean }),
      Schema.Struct({ ...preview, ...toml }),
      Schema.Struct({ ...preview, ...jsonc, would_update_vscode_settings: Schema.Boolean }),
      Schema.Struct({
        message: Schema.String,
        converted: Schema.Literal(false),
        path: Schema.String,
        dry_run: Schema.optionalKey(Schema.Never),
        schema: Schema.optionalKey(Schema.Never),
      }),
    ]),
  ),
  validate: ordered(
    Schema.Struct({
      ...versioned,
      valid: Schema.Boolean,
      complete: Schema.Boolean,
      stopped_at: Schema.optionalKey(Schema.String),
      file: Schema.String,
      format,
      remotes: strings,
      unknown_values: Schema.Int,
      deferred: Schema.Array(
        Schema.Struct({
          check: Schema.String,
          reason: Schema.String,
          waits_on: strings,
          remote: Schema.optionalKey(Schema.String),
        }),
      ),
      errors: Schema.Array(problem),
      warnings: Schema.Array(problem),
    }),
  ),
  diff: ordered(
    Schema.Struct({
      ...comparison,
      changes: Schema.Array(Schema.Struct(change)),
      counts: Schema.Struct(counts),
    }),
  ),
  pull: ordered(
    Schema.Struct({
      ...comparison,
      config_path: Schema.String,
      format,
      destination: Schema.Struct({
        scope: Schema.String,
        created: Schema.Boolean,
        label: Schema.optionalKey(Schema.String),
      }),
      dry_run: Schema.Boolean,
      wrote: Schema.Boolean,
      changes: Schema.Array(
        Schema.Struct({
          ...change,
          written: Schema.Boolean,
          skipped_reason: Schema.optionalKey(Schema.Literals(Object.values(pullSkipReasons))),
          document_path: Schema.optionalKey(strings),
        }),
      ),
      warnings: Schema.Array(
        Schema.Struct({
          kind: Schema.String,
          path: Schema.optionalKey(strings),
          missing_fields: Schema.optionalKey(
            Schema.Array(
              Schema.Struct({ path: strings, env_variable: Schema.optionalKey(Schema.String) }),
            ),
          ),
        }),
      ),
      counts: Schema.Struct({ ...counts, written: Schema.Int, skipped: Schema.Int }),
    }),
  ),
  push: ordered(
    Schema.Struct({
      ...versioned,
      project_ref: Schema.String,
      is_branch: Schema.optionalKey(Schema.Boolean),
      branch: Schema.optionalKey(Schema.String),
      parent_project_ref: Schema.optionalKey(Schema.String),
      env_sourced: Schema.optionalKey(Schema.Array(Schema.Struct({ path: strings, origin }))),
      target: Schema.Struct({
        project_ref: Schema.String,
        parent_project_ref: Schema.optionalKey(Schema.String),
      }),
      services: Schema.Array(
        Schema.Struct({
          service: Schema.Literals([...PUSH_RESOURCES, "experimental.webhooks"]),
          status: Schema.Literals(Object.values(serviceStatuses)),
          changes: paths,
        }),
      ),
      unsupported: paths,
      unencodable: Schema.Array(Schema.Struct({ path: strings, reason: Schema.String })),
      forced: Schema.Array(Schema.Struct({ path: strings, value: Schema.Unknown })),
      unmanaged: paths,
      secrets: Schema.Struct({
        sent: paths,
        unchanged: paths,
        not_set: paths,
        gated: paths,
        unencodable: paths,
        skipped: paths,
      }),
      remote_only: Schema.Int,
      scope,
    }),
  ),
};
