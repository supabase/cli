import { Effect, Schema } from "effect";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { aqua } from "../../../command-internal/colors.ts";
import { migrationDbRuntime } from "../migration.layers.ts";
import { migrationRepair } from "./repair.handler.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withFlagSearchHints, withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  versions: Argument.String("version").pipe(
    Argument.withDescription("Migration version(s) to repair."),
    Argument.variadic(),
  ),
  status: Flag.Literals("status", ["applied", "reverted"] as const).pipe(
    withFlagSearchHints({ intents: ["mark a migration as applied or reverted"] }),
    Flag.withDescription("Version status to update."),
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
  password: CliConfigKeys.linkedDb.password.flag({
    name: "password",
    alias: "p",
    description:
      "Database password for the project selected with --remote. Not used for the local database or a database URL.",
  }),
} as const;

export type MigrationRepairFlags = CliCommand.Command.Config.Infer<typeof config>;

const MigrationRepairResult = Schema.Struct({
  versions: Schema.Array(Schema.String),
  status: Schema.Literals(["applied", "reverted"]),
  repairAll: Schema.Boolean,
  message: Schema.Literal("Migration history repaired"),
});

export const migrationRepairDeclaration = {
  config,
  output: MigrationRepairResult,
  handler: (flags: MigrationRepairFlags) =>
    migrationRepair({ ...flags, versions: flags.versions.map(String) }),
  hooks: {
    onResultReady: (
      { hookData }: Effect.Success<ReturnType<typeof migrationRepair>>,
      { ux }: ResultReadyContext,
    ) =>
      ux
        .writeStdoutLine(() => `Finished ${aqua("supabase migration repair")}.`)
        .pipe(Effect.andThen(hookData)),
  },
};

export const migrationRepairCommand = Command.make("repair", config).pipe(
  withSearchHints({
    intents: [
      "fix a mismatch between local and remote migration history",
      "mark a migration as applied or reverted",
      "resolve out of sync migration versions",
    ],
    keywords: ["out of sync", "mismatch", "history table"],
  }),
  withManagedHandler({
    ...migrationRepairDeclaration,
    runtime: migrationDbRuntime(["migration", "repair"]),
  }),
  withSidebar({ title: "Repair migration history table" }),
  Command.withDescription("Repair the migration history table."),
  Command.withShortDescription("Repair the migration history table"),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact("destructive"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["status"] },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
