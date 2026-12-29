import { Effect, Schema } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { RecordTelemetryValue } from "../../../telemetry/command-telemetry.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { migrationSquashRuntime } from "../migration.layers.ts";
import { migrationSquash } from "./squash.handler.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  version: Flag.String("version").pipe(
    Flag.annotate(RecordTelemetryValue, true),
    Flag.withDescription("Squash up to the specified version."),
    Flag.optional,
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
  password: CliConfigKeys.linkedDb.password.flag({
    name: "password",
    alias: "p",
    description:
      "Database password for the project selected with --remote. Not used for the local database or a database URL.",
  }),
} as const;

export type MigrationSquashFlags = CliCommand.Command.Config.Infer<typeof config>;

const MigrationSquashResult = Schema.Struct({
  squashedInto: Schema.String,
  removed: Schema.Array(Schema.String),
  removeFailures: Schema.Array(Schema.Struct({ path: Schema.String, message: Schema.String })),
  alreadyEarliest: Schema.Boolean,
  isLocal: Schema.Boolean,
  baselinedVersion: Schema.NullOr(Schema.String),
  message: Schema.Literal("Migrations squashed"),
});

export const migrationSquashDeclaration = {
  config,
  output: MigrationSquashResult,
  handler: migrationSquash,
  hooks: {
    onResultReady: (
      { output }: Effect.Success<ReturnType<typeof migrationSquash>>,
      { ux }: ResultReadyContext,
    ) =>
      ux
        .writeStdoutLine(() => `Finished ${aqua("supabase migration squash")}.`)
        .pipe(
          Effect.andThen(
            output.isLocal
              ? ux.writeStderrLine(
                  `Run ${aqua("supabase migration repair --status applied --remote")} to update your remote migration history table.`,
                  { suppressInMachineMode: true },
                )
              : Effect.void,
          ),
        ),
  },
};

export const migrationSquashCommand = Command.make("squash", config).pipe(
  withSearchHints({
    intents: [
      "combine many migration files into one",
      "clean up and shrink migration history",
      "merge old migrations into a single baseline",
    ],
    keywords: ["consolidate", "baseline", "collapse"],
  }),
  withManagedHandler({ ...migrationSquashDeclaration, runtime: migrationSquashRuntime }),
  Command.withDescription("Squash migrations to a single file."),
  Command.withShortDescription("Squash migrations to a single file"),
  Command.withExamples([
    {
      command: "supabase migration squash --version 20240414044403",
      description: "Squash local migrations up to the specified version",
    },
  ]),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["version"] },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
