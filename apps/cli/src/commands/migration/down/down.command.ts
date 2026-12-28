import { Schema } from "effect";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";

import { MigrationChecksReportSchema } from "../../../command-internal/migration-checks.ts";
import { migrationDbRuntime } from "../migration.layers.ts";
import { migrationDown } from "./down.handler.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  // `--last` is conceptually a uint (default 1); Effect has no uint type, so negatives are
  // rejected explicitly.
  last: Flag.Int("last").pipe(
    Flag.withDescription("Reset up to the last n migration versions."),
    Flag.withDefault(1),
    Flag.mapTryCatch(
      (value) => {
        if (value < 0) {
          throw new Error(`invalid argument "${value}" for "--last" flag: must be greater than 0`);
        }
        return value;
      },
      (err) => (err instanceof Error ? err.message : String(err)),
    ),
  ),
  skipChecks: Flag.Boolean("skip-checks").pipe(
    Flag.withDescription(
      "When replaying migrations, skip the [db.migrations.checks] security checks.",
    ),
    Flag.withDefault(false),
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
} as const;

export type MigrationDownFlags = CliCommand.Command.Config.Infer<typeof config>;

const MigrationDownResult = Schema.Struct({
  version: Schema.String,
  last: Schema.Finite,
  message: Schema.Literal("Migrations reverted"),
  checks: Schema.optionalKey(MigrationChecksReportSchema),
});

export const migrationDownDeclaration = {
  config,
  output: MigrationDownResult,
  handler: migrationDown,
};

export const migrationDownCommand = Command.make("down", config).pipe(
  withSearchHints({
    intents: [
      "reset the database back the last N migrations (drops all data)",
      "replay migrations minus the most recent N, wiping user schemas",
    ],
    keywords: ["last n versions", "most recent migrations"],
  }),
  withManagedHandler({
    ...migrationDownDeclaration,
    runtime: migrationDbRuntime(["migration", "down"]),
  }),
  withSidebar({ title: "Reset migrations to a prior version" }),
  Command.withDescription("Resets applied migrations up to the last n versions."),
  Command.withShortDescription("Resets applied migrations up to the last n versions"),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["last", "skip-checks"] },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
