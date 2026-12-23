import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { dbReset } from "./reset.handler.ts";
import { dbResetRuntimeLayer } from "./reset.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withFlagSearchHints, withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  noSeed: CliConfigKeys.db.seed.enabled.flag({
    name: "no-seed",
    description: "Skip running the seed script after reset.",
    map: (skip) => (skip ? false : undefined),
  }),
  sqlPaths: CliConfigKeys.db.seed.sqlPaths.flag({
    name: "sql-paths",
    description:
      "Override db.seed.sql_paths for this reset. May be repeated; each value accepts a SQL file path or glob pattern relative to the supabase directory and force-enables seeding.",
    also: [[CliConfigKeys.db.seed.enabled, true]],
  }),
  version: Flag.String("version").pipe(
    withFlagSearchHints({ intents: ["reset the database to a specific migration version"] }),
    Flag.withDescription("Reset up to the specified version."),
    Flag.optional,
  ),
  last: Flag.Int("last").pipe(
    Flag.withDescription("Reset the database and skip the last n local migrations."),
    Flag.optional,
  ),
  skipChecks: Flag.Boolean("skip-checks").pipe(
    Flag.withDescription(
      "When replaying migrations, skip the [db.migrations.checks] security checks.",
    ),
    Flag.withDefault(false),
  ),
} as const;

export type DbResetFlags = CliCommand.Command.Config.Infer<typeof config>;

export const dbResetCommand = Command.make("reset", config).pipe(
  withSearchHints({
    intents: [
      "wipe my local database and start fresh",
      "rebuild the database from my migrations and seed data",
      "get back to a clean state after local experiments",
    ],
    keywords: ["wipe", "fresh", "seed", "recreate", "drop schemas"],
  }),
  withSidebar({ title: "Reset local database" }),
  Command.withDescription("Resets a database to current migrations."),
  Command.withShortDescription("Resets a database to current migrations"),
  Command.withExamples([
    {
      command: "supabase db reset --no-seed",
      description: "Reset the local database without running seed scripts",
    },
    {
      command: "supabase db reset --sql-paths seed.sql --sql-paths fixtures/test.sql",
      description: "Reset the local database using seed files relative to supabase/",
    },
  ]),
  Command.withHandler((flags) =>
    dbReset(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(dbResetRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      {
        operations: [],
        noApiEffectFlags: ["no-seed", "sql-paths", "version", "last", "skip-checks"],
      },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
