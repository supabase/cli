import { Schema } from "effect";
import { Command } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { migrationFetchRuntime } from "../migration.layers.ts";
import { migrationFetch } from "./fetch.handler.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = targetFlags({ subject: "database", dbUrl: true });

export type MigrationFetchFlags = CliCommand.Command.Config.Infer<typeof config>;

export const migrationFetchDeclaration = {
  config,
  output: Schema.Struct({
    files: Schema.Array(Schema.String),
    message: Schema.Literal("Migration history fetched"),
  }),
  handler: migrationFetch,
};

export const migrationFetchCommand = Command.make("fetch", config).pipe(
  withSearchHints({
    intents: [
      "replace local migration files with the remote migration history",
      "recover migration sql from the remote history table",
      "rebuild my local migrations folder from the remote project",
    ],
    keywords: ["recover", "remote history"],
  }),
  Command.withDescription("Fetch migration files from history table."),
  Command.withShortDescription("Fetch migration files from history table"),
  withManagedHandler({
    ...migrationFetchDeclaration,
    runtime: migrationFetchRuntime,
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "reads the remote migration history and writes only local migration files",
  }),
  withImpact("destructive"),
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
