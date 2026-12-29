import { FlagDocumentation } from "../../../command-internal/flag-documentation.ts";
import { Effect, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig, dbConfigPoolerFallback } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { removedFlag } from "../../../command-internal/removed-command.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { parseSchemaFlags } from "../../../command-internal/schema-flags.ts";
import { dbPull } from "./pull.handler.ts";
import { dbPullRuntime, PullPreflight, pullPreflightLayer } from "./pull.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  name: Argument.String("migration name").pipe(
    Argument.withDescription("Optional name for the migration file."),
    Argument.optional,
  ),
  // Mutually exclusive with `--diff-engine`. Optional so the mutex tracks whether the flag was
  // passed.
  declarative: Flag.Boolean("declarative").pipe(
    Flag.withDescription(
      "Replace the declarative schema tree from the selected database instead of creating a migration; migration history is not updated.",
    ),
    Flag.optional,
  ),
  // Kept parsed (and hidden) only so using it produces the removal error instead of an
  // unknown-flag parse error; bound to its config key because `db diff` owns the same name.
  usePgDelta: CliConfigKeys.experimental.pgdelta.enabled.flag({
    name: "use-pg-delta",
    description: "Removed: use --declarative instead.",
    hidden: true,
  }),
  diffEngine: Flag.Literals("diff-engine", ["migra", "pg-delta"] as const).pipe(
    Flag.withDescription("Diff engine to use for migration-style db pull."),
    Flag.annotate(FlagDocumentation, { defaultValue: "pg-delta" }),
    Flag.optional,
  ),
  strictCoverage: Flag.Boolean("strict-coverage").pipe(
    Flag.withDescription(
      "Fail when bundled pg-delta finds schema objects it cannot manage instead of leaving them unmanaged.",
    ),
    Flag.withDefault(false),
  ),
  schema: Flag.String("schema").pipe(
    Flag.withAlias("s"),
    Flag.withDescription("Comma separated list of schema to include."),
    Flag.atLeast(0),
    Flag.mapTryCatch(
      (rawValues) => parseSchemaFlags(rawValues),
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
  password: CliConfigKeys.linkedDb.password.flag({
    name: "password",
    alias: "p",
    description:
      "Database password for the project selected with --remote. Not used for the local database or a database URL.",
  }),
} as const;

export type DbPullFlags = CliCommand.Command.Config.Infer<typeof config>;

const DECLARATIVE_SUGGESTION =
  "Use --declarative to pull the declarative schema. The diff engine is chosen with --diff-engine or experimental.pgdelta.enabled in the config file.";

const EXPERIMENTAL_SUGGESTION =
  "Use --declarative to pull per-object schema files, or pass --experimental=false (or unset SUPABASE_EXPERIMENTAL) for a migration pull.";

export const dbPullDeclaration = {
  config,
  output: Schema.Union([
    Schema.Struct({
      declarative: Schema.Literal(true),
      schemaWritten: Schema.String,
      remoteHistoryUpdated: Schema.Literal(false),
      engine: Schema.Literal("pg-delta"),
      message: Schema.Literal("Declarative schema pulled."),
    }),
    Schema.Struct({
      declarative: Schema.Literal(false),
      schemaWritten: Schema.String,
      schemaFiles: Schema.Array(Schema.String),
      remoteHistoryUpdated: Schema.Boolean,
      engine: Schema.Literals(["pg-delta", "migra"]),
      message: Schema.Literal("Schema pulled."),
    }),
  ]),
  handler: (flags: DbPullFlags) =>
    Effect.gen(function* () {
      const { projectEnv } = yield* yield* PullPreflight;
      return yield* dbPull(flags, projectEnv);
    }),
  hooks: {
    onFlagsParsed: (flags: DbPullFlags) =>
      Effect.gen(function* () {
        if (Option.isSome(flags.usePgDelta)) {
          return yield* removedFlag("--use-pg-delta", DECLARATIVE_SUGGESTION);
        }
        const { experimental } = yield* yield* PullPreflight;
        if (experimental) {
          return yield* removedFlag(
            "The --experimental structured-dump mode of db pull",
            EXPERIMENTAL_SUGGESTION,
          );
        }
      }),
    onResultReady: (_result: unknown, { ux }: ResultReadyContext) =>
      ux.writeStdoutLine(() => `Finished ${aqua("supabase db pull")}.`),
  },
};

export const dbPullCommand = Command.make("pull", config).pipe(
  withSearchHints({
    intents: [
      "download schema changes from the hosted database into a migration",
      "sync remote database changes to my local migrations",
      "capture changes made directly on the remote database as a migration file",
    ],
    keywords: ["remote schema"],
  }),
  Command.withDescription(
    "Migration mode compares supabase/migrations with the selected live database (the local database by default, or the one --remote selects), writes the complete difference as migration files, and records them in that database's migration history; a hosted database asks for confirmation first, or needs --yes in a non-interactive run. --declarative instead replaces the declarative schema tree and does not create migrations or update migration history.",
  ),
  Command.withShortDescription("Pull schema from a database"),
  withManagedHandler({ ...dbPullDeclaration, runtime: dbPullRuntime }),
  Command.provide(pullPreflightLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact({ default: "write", when: [{ flag: "declarative", impact: "destructive" }] }),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      {
        operations: [],
        noApiEffectFlags: [
          "declarative",
          "use-pg-delta",
          "diff-engine",
          "strict-coverage",
          "schema",
        ],
      },
      dbConfig,
      dbConfigPoolerFallback,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
