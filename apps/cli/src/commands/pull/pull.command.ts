import { withSidebar } from "../../command-internal/command-sidebar.ts";
import type * as CliCommand from "effect/cli/Command";
import { Command, Flag } from "effect/cli";

import { withPermissions } from "../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose, withCondition } from "../../command-internal/command-permissions/model.ts";
import { configPullRun } from "../../command-internal/config-pull-run.ts";
import {
  dbConfigLinked,
  dbConfigPoolerFallbackLinked,
} from "../../command-internal/db-config.layer.ts";
import { projectRefPicker } from "../../config/project-ref.layer.ts";
import { branchResolution } from "../../command-internal/target/branch-resolution.ts";
import { functionsDownload } from "../../shared/functions/download.ts";
import { linkedProjectCache } from "../../telemetry/linked-project-cache.layer.ts";
import { withCliConfigFlags } from "../../config/cli-config-flags.ts";
import { Layer, Schema } from "effect";
import {
  withManagedHandler,
  type ResultReadyContext,
} from "../../command-internal/command-executor.ts";
import { OutputFlagPolicy } from "../../command-internal/output-flag-policy.ts";
import { renderPullSummary } from "./pull.format.ts";
import type { PullAggregate } from "./pull.types.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../command-internal/global-flags.ts";
import { pull } from "./pull.handler.ts";
import { pullRuntime } from "./pull.layers.ts";
import { cliConfigValuesLayer } from "../../config/cli-config-values.layer.ts";
import { withTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { withImpact } from "../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../command-internal/target/target-flags.ts";
import { noStackSelectorFlags } from "../../command-internal/stack-target.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  remoteLabel: Flag.String("remote-label").pipe(
    Flag.withDescription(
      "Name of the [remotes.*] block the config step writes into, overriding the block it would otherwise reuse or create.",
    ),
    Flag.optional,
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show what would be pulled without writing or changing anything."),
    Flag.withDefault(false),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Write even when the project config file, supabase/migrations, or supabase/functions has uncommitted or untracked changes in git.",
    ),
    Flag.withDefault(false),
  ),
  withMigrationHistory: Flag.Boolean("with-migration-history").pipe(
    Flag.withDescription(
      "Fetch the remote migration history table into supabase/migrations, even when it already has files. Runs automatically when supabase/migrations is missing or empty.",
    ),
    Flag.withDefault(false),
  ),
} as const;

// `--dry-run` returns after the target and config reads, so the database and function steps run
// only without it.
const stepsRun = { flag: "dry-run", is: false } as const;

export type PullFlags = CliCommand.Command.Config.Infer<typeof config>;

// Let pull reject every -o value with its own --output-format guidance.
export const pullFlagValidation = Layer.succeed(OutputFlagPolicy, {
  accepts: GLOBAL_OUTPUT_FORMATS,
});
export const pullDelivery = {
  config,
  handler: pull,
  output: Schema.Record(Schema.String, Schema.Unknown),
  hooks: {
    onResultReady: ({ hookData }: { hookData: PullAggregate }, { ux }: ResultReadyContext) =>
      ux.writeStdout(() => renderPullSummary(hookData)),
  },
};

export const pullCommand = Command.make("pull", config).pipe(
  withSearchHints({
    intents: [
      "download remote config, schema and functions in one step",
      "refresh my local project from production",
    ],
    keywords: ["sync", "refresh"],
  }),
  withSidebar({ category: "general" }),
  Command.withDescription(
    "Refreshes local project state from a linked Supabase project or branch in one step: pulls config into the project config file, optionally fetches the remote migration history table, pulls the database schema into supabase/migrations (also updating that database's migration history), and downloads every Edge Function's source. Asks for confirmation (default No) before writing, because the database step records the migration in the remote migration history table: an interactive terminal is prompted, and --output-format json|stream-json or a non-interactive run needs --yes (or SUPABASE_YES in the shell environment) — use --dry-run to preview first.",
  ),
  Command.withShortDescription("Pull remote project state into the local checkout"),
  Command.withExamples([
    {
      command: "supabase pull",
      description: "Pull config, schema, and functions from the linked project",
    },
    {
      command: "supabase pull --remote=staging",
      description: "Pull from the 'staging' branch of the linked project",
    },
    {
      command: "supabase pull --dry-run",
      description: "Preview what would be pulled without writing anything",
    },
    {
      command: "supabase pull --remote-label staging",
      description: "Write pulled config into the remotes.staging block",
    },
    {
      command: "supabase pull --with-migration-history",
      description: "Fetch migration history, replacing matching local migration files",
    },
  ]),
  withPermissions(
    compose(
      branchResolution,
      projectRefPicker,
      configPullRun,
      linkedProjectCache,
      {
        operations: [
          {
            operationId: "v1-get-pooler-config",
            kind: "required",
            when: [stepsRun],
            context:
              "the direct database host is unreachable (IPv4-only network) and there is no usable saved supabase/.temp/pooler-url; the database steps get the resolved ref, so this needs no --remote",
          },
        ],
        noApiEffectFlags: ["remote-label", "force", "with-migration-history"],
      },
      withCondition(dbConfigLinked, stepsRun),
      withCondition(dbConfigPoolerFallbackLinked, stepsRun),
      withCondition(functionsDownload, stepsRun),
    ),
  ),
  withManagedHandler({ ...pullDelivery, runtime: pullRuntime }),
  Command.provide(pullFlagValidation, { local: true }),
  Command.provide(noStackSelectorFlags),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "no" }),
  withImpact({
    default: "destructive",
    when: [
      { flag: "dry-run", impact: "read" },
      { flag: "force", impact: "destructive" },
    ],
  }),
);
