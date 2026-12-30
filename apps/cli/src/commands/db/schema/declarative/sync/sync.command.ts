import { FlagDocumentation } from "../../../../../command-internal/flag-documentation.ts";
import { Effect, Layer, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../../../command-internal/command-permissions/model.ts";
import { withCliConfigFlags } from "../../../../../config/cli-config-flags.ts";
import {
  CommandExecutor,
  type ResultReadyContext,
} from "../../../../../command-internal/command-executor.ts";
import { parseSchemaFlags } from "../../../../../command-internal/schema-flags.ts";
import {
  dbSchemaDeclarativeSharedBase,
  dbSchemaDeclarativeSharedFlags,
} from "../declarative.shared.ts";
import { dbSchemaDeclarativeSync } from "./sync.handler.ts";
import { dbSchemaDeclarativeSyncRuntimeLayer } from "./sync.layers.ts";
import { cliConfigValuesLayer } from "../../../../../config/cli-config-values.layer.ts";
import { pgDeltaAccess } from "../declarative.gate.ts";
import { withImpact } from "../../../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAG_NAMES } from "../../../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../../../command-internal/search-hints.ts";

const config = {
  schema: Flag.String("schema").pipe(
    Flag.withAlias("s"),
    Flag.withDescription("Comma separated list of schema to include."),
    Flag.atLeast(0),
    // CSV-splits each occurrence so `-s public,auth` includes the two schemas separately, same
    // as `gen types`/`db lint`'s quoted-comma parsing.
    Flag.mapTryCatch(
      (rawValues) => parseSchemaFlags(rawValues),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
  file: Flag.String("file").pipe(
    Flag.withAlias("f"),
    Flag.withDescription("Saves schema diff to a new migration file."),
    Flag.annotate(FlagDocumentation, { defaultValue: "declarative_sync" }),
    Flag.optional,
  ),
  name: Flag.String("name").pipe(
    Flag.withDescription("Name for the generated migration file."),
    Flag.optional,
  ),
  // Mutually exclusive with `--no-apply`, keyed off presence not value, so model with `Option`
  // so `--apply=false --no-apply` still trips the conflict.
  apply: Flag.Boolean("apply").pipe(
    Flag.withDescription("Apply the generated migration to the local database without prompting."),
    Flag.optional,
  ),
  noApply: Flag.Boolean("no-apply").pipe(
    Flag.withDescription(
      "Generate the migration file without prompting or applying it to the local database.",
    ),
    Flag.optional,
  ),
  failOnDestructive: Flag.Boolean("fail-on-destructive").pipe(
    Flag.withDescription(
      "Exit non-zero without writing a migration when sync warns about destructive changes, like DROP TABLE or DROP COLUMN.",
    ),
    Flag.withDefault(false),
  ),
  strictFunctionBodies: Flag.Boolean("strict-function-bodies").pipe(
    Flag.withDescription(
      "Fail when a function or procedure body in the declarative schema is invalid or cannot be validated, instead of warning.",
    ),
    Flag.withDefault(false),
  ),
  exitCode: Flag.Boolean("exit-code").pipe(
    Flag.withDescription(
      "Exit with status 2 when schema changes are found, without prompting, writing or applying a migration (errors keep exiting 1).",
    ),
    Flag.withDefault(false),
  ),
} as const;

// `--no-cache` is a shared flag on the `declarative` group (read from the parent),
// so the handler input merges it in alongside the leaf's own flags.
export type DbSchemaDeclarativeSyncFlags = CliCommand.Command.Config.Infer<typeof config> & {
  readonly noCache: boolean;
  readonly strictCoverage: boolean;
};

export const syncDeclaration = {
  config: { ...config, ...dbSchemaDeclarativeSharedFlags },
  handler: dbSchemaDeclarativeSync,
  output: Schema.UndefinedOr(
    Schema.Struct({
      changed: Schema.Boolean,
      sql: Schema.String,
      destructive: Schema.Array(Schema.String),
      message: Schema.String,
    }),
  ),
  hooks: {
    onResultReady: (
      { output }: Effect.Success<ReturnType<typeof dbSchemaDeclarativeSync>>,
      { ux }: ResultReadyContext,
    ) =>
      output?.changed
        ? ux.writeStderrLine("Exiting 2: schema changes found (--exit-code).", {
            suppressInMachineMode: true,
          })
        : Effect.void,
  },
};

export const dbSchemaDeclarativeSyncCommand = Command.make("sync", config).pipe(
  withSearchHints({
    intents: [
      "turn my declarative schema edits into a new migration",
      "create a migration from changes to schema files",
      "apply declarative schema changes to the local database",
    ],
    keywords: ["schema files"],
  }),
  Command.withDescription(
    "Compares the supabase/migrations baseline with the complete declarative schema tree and writes the difference as migration files. When a legacy export omits known implicit extensions, interactive sync can add declarations and re-plan before writing. Use --no-apply for non-interactive generation without changing the local database; --apply or global --yes applies locally and updates local migration history.",
  ),
  Command.withShortDescription("Generate a new migration from declarative schema"),
  withPermissions(
    compose({
      operations: [],
      noApiEffectFlags: [
        "schema",
        "file",
        "name",
        "apply",
        "no-apply",
        "fail-on-destructive",
        "exit-code",
        "no-cache",
        "strict-coverage",
        "strict-function-bodies",
        ...STACK_SELECTOR_FLAG_NAMES,
      ],
    }),
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      // `--no-cache` is shared on the parent group; read the resolved value there.
      const shared = yield* dbSchemaDeclarativeSharedBase;
      const merged: DbSchemaDeclarativeSyncFlags = {
        ...flags,
        noCache: shared.noCache,
        strictCoverage: shared.strictCoverage,
      };
      return yield* CommandExecutor.use((executor) =>
        executor.run(syncDeclaration, merged, Layer.empty),
      );
    }),
  ),
  Command.provide(dbSchemaDeclarativeSyncRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  pgDeltaAccess.annotate,
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact({ default: "destructive", when: [{ flag: "exit-code", impact: "read" }] }),
);
