import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { CliConfigKeys } from "../../../config/cli-config-keys.ts";
import { type Effect, Schema } from "effect";
import { aqua } from "../../../command-internal/colors.ts";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../../command-internal/command-executor.ts";
import { dbPush } from "./push.handler.ts";
import { dbPushRuntime } from "./push.layers.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { STACK_SELECTOR_FLAGS } from "../../../command-internal/stack-target.ts";
import { withFlagSearchHints, withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  includeAll: Flag.Boolean("include-all").pipe(
    withFlagSearchHints({
      intents: [
        "apply migrations with older timestamps than the last one",
        "push out-of-order migrations that were skipped",
      ],
      keywords: ["out-of-order", "older timestamp", "skipped"],
    }),
    Flag.withDescription("Include all migrations not found in the migration history table."),
    Flag.withDefault(false),
  ),
  includeRoles: Flag.Boolean("include-roles").pipe(
    Flag.withDescription("Include custom roles from supabase/roles.sql."),
    Flag.withDefault(false),
  ),
  includeSeed: CliConfigKeys.db.seed.enabled.flag({
    name: "include-seed",
    description: "Include seed data from your config.",
  }),
  skipVault: Flag.Boolean("skip-vault").pipe(
    Flag.withDescription("Skip updating vault secrets from the config file."),
    Flag.withDefault(false),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    withFlagSearchHints({
      intents: ["preview which migrations would be applied"],
      keywords: ["dry run"],
    }),
    Flag.withDescription(
      "Print the migrations that would be applied, but don't actually apply them.",
    ),
    Flag.withDefault(false),
  ),
  ...targetFlags({ subject: "database", dbUrl: true }),
  password: CliConfigKeys.linkedDb.password.flag({
    name: "password",
    alias: "p",
    description:
      "Database password for the project selected with --remote. Not used for the local database or a database URL.",
  }),
} as const;

export type DbPushFlags = CliCommand.Command.Config.Infer<typeof config>;

export const dbPushDeclaration = {
  config,
  output: Schema.Struct({
    upToDate: Schema.Boolean,
    dryRun: Schema.Boolean,
    migrations: Schema.Array(Schema.String),
    seeds: Schema.Array(Schema.String),
    roles: Schema.Array(Schema.String),
    message: Schema.Literals([
      "Local database is up to date.",
      "Remote database is up to date.",
      "Finished supabase db push.",
    ]),
  }),
  handler: dbPush,
  hooks: {
    onResultReady: (
      { output }: Effect.Success<ReturnType<typeof dbPush>>,
      { ux }: ResultReadyContext,
    ) =>
      ux.writeStdoutLine(() =>
        output.upToDate ? output.message : `Finished ${aqua("supabase db push")}.`,
      ),
  },
};

export const dbPushCommand = Command.make("push", config).pipe(
  withSearchHints({
    intents: [
      "apply my local migrations to the hosted project",
      "send migrations, roles and seed data to the remote database",
    ],
    keywords: ["migrate", "apply", "vault secrets", "roles.sql"],
  }),
  withSidebar({ title: "Push migration to remote database" }),
  Command.withDescription(
    "Push new migrations to a database. Vault secrets from the config file are updated before migrations unless --skip-vault is set.",
  ),
  Command.withShortDescription("Push new migrations to a database"),
  Command.withExamples([
    {
      command: "supabase db push --dry-run",
      description: "Preview changes to the local database without applying them",
    },
  ]),
  withManagedHandler({ ...dbPushDeclaration, runtime: dbPushRuntime }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "selectable", consent: "no" }),
  withImpact({ default: "destructive", when: [{ flag: "dry-run", impact: "read" }] }),
  Command.withGlobalFlags(STACK_SELECTOR_FLAGS),
  withPermissions(
    compose(
      {
        operations: [],
        noApiEffectFlags: ["include-all", "include-roles", "include-seed", "skip-vault", "dry-run"],
      },
      dbConfig,
      withCondition(linkedProjectCache, { dbTarget: ["linked"] }),
      branchResolution,
    ),
  ),
);
