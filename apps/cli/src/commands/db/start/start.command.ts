import { Effect } from "effect";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { MigrationChecksSkipped } from "../../../command-internal/migration-checks.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { dbStart } from "./start.handler.ts";
import { dbStartRuntimeLayer } from "./start.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import {
  STACK_SELECTOR_FLAGS,
  STACK_SELECTOR_FLAG_NAMES,
} from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  fromBackup: Flag.String("from-backup").pipe(
    Flag.withDescription("Path to a logical backup file."),
    Flag.optional,
  ),
  skipChecks: Flag.Boolean("skip-checks").pipe(
    Flag.withDescription(
      "When replaying local migrations, skip the [db.migrations.checks] security checks.",
    ),
    Flag.withDefault(false),
  ),
} as const;

export type DbStartFlags = CliCommand.Command.Config.Infer<typeof config>;

export const dbStartCommand = Command.make("start", config).pipe(
  withSearchHints({
    intents: [
      "start only the local postgres without the other services",
      "boot a standalone local database",
    ],
    keywords: ["standalone"],
  }),
  withSidebar({ title: "Start only the local database" }),
  Command.withDescription("Starts local Postgres database."),
  Command.withShortDescription("Starts local Postgres database"),
  Command.withHandler((flags) =>
    dbStart(flags).pipe(
      Effect.provideService(MigrationChecksSkipped, flags.skipChecks),
      withCommandTelemetry({ flags, config }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(dbStartRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("write"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions({
    operations: [],
    noApiEffectFlags: ["from-backup", "skip-checks", ...STACK_SELECTOR_FLAG_NAMES],
  }),
);
