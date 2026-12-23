import { Effect, Schema } from "effect";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";

import { MigrationChecksReportSchema } from "../../../command-internal/migration-checks.ts";
import { migrationDbRuntime } from "../migration.layers.ts";
import { migrationUp } from "./up.handler.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  includeAll: Flag.Boolean("include-all").pipe(
    Flag.withDescription("Include all migrations not found in the migration history table."),
    Flag.withDefault(false),
  ),
  skipChecks: Flag.Boolean("skip-checks").pipe(
    Flag.withDescription("Apply migrations without the [db.migrations.checks] security checks."),
    Flag.withDefault(false),
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
} as const;

export type MigrationUpFlags = CliCommand.Command.Config.Infer<typeof config>;

const MigrationUpResult = Schema.Struct({
  applied: Schema.Array(Schema.String),
  message: Schema.Literal("Migrations applied"),
  checks: Schema.optionalKey(MigrationChecksReportSchema),
});

export const migrationUpDeclaration = {
  config,
  output: MigrationUpResult,
  handler: migrationUp,
  hooks: {
    onResultReady: (
      { hookData }: Effect.Success<ReturnType<typeof migrationUp>>,
      { ux }: ResultReadyContext,
    ) =>
      // A run that applied migrations already reported them and their security checks.
      hookData.upToDate
        ? ux.writeStdoutLine(
            () => `${hookData.isLocal ? "Local" : "Remote"} database is up to date.`,
          )
        : Effect.void,
  },
};

export const migrationUpCommand = Command.make("up", config).pipe(
  withSearchHints({
    intents: [
      "apply migrations that are still pending",
      "apply new migration files to the local database without wiping data",
      "migrate the database forward",
    ],
    keywords: ["migrate", "apply"],
  }),
  withManagedHandler({
    ...migrationUpDeclaration,
    runtime: migrationDbRuntime(["migration", "up"]),
  }),
  withSidebar({ title: "Apply pending migration files" }),
  Command.withDescription("Apply pending migrations to a database."),
  Command.withShortDescription("Apply pending migrations to a database"),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["include-all", "skip-checks"] },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
