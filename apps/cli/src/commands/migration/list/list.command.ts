import { Effect, Schema } from "effect";
import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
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

import { migrationDbRuntime } from "../migration.layers.ts";
import { migrationList } from "./list.handler.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  password: CliConfigKeys.linkedDb.password.flag({
    name: "password",
    alias: "p",
    description:
      "Database password for the project selected with --remote. Not used for the local database or a database URL.",
  }),
} as const;

export type MigrationListFlags = CliCommand.Command.Config.Infer<typeof config>;

const MigrationListResult = Schema.Struct({
  migrations: Schema.Array(
    Schema.Struct({ local: Schema.String, remote: Schema.String, time: Schema.String }),
  ),
  message: Schema.Literal("Migrations listed"),
});

export const migrationListDeclaration = {
  config,
  output: MigrationListResult,
  handler: migrationList,
  hooks: {
    onResultReady: (
      { hookData }: Effect.Success<ReturnType<typeof migrationList>>,
      { ux }: ResultReadyContext,
    ) => ux.writeStdout(hookData),
  },
};

export const migrationListCommand = Command.make("list", config).pipe(
  withSearchHints({
    intents: [
      "see which migrations have been applied",
      "compare local migration files with the remote history",
      "check what is pending to deploy",
    ],
    keywords: ["applied", "pending"],
  }),
  withManagedHandler({
    ...migrationListDeclaration,
    runtime: migrationDbRuntime(["migration", "list"]),
  }),
  withSidebar({ title: "List all migrations" }),
  Command.withDescription(
    "List local migration files and the migration history of the target database.",
  ),
  Command.withShortDescription("List local files and the target database's migration history"),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "none", consentExemptReason: "read-only" }),
  withImpact("read"),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: [] },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
