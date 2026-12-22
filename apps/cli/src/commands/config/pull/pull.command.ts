import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import type * as CliCommand from "effect/cli/Command";
import { Command, Flag } from "effect/cli";

import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { configPullRun } from "../../../command-internal/config-pull-run.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { GLOBAL_OUTPUT_FORMATS } from "../../../command-internal/global-flags.ts";
import { managementApiRuntimeLayer } from "../../../command-internal/management-api-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { configPull } from "./pull.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  remoteLabel: Flag.String("remote-label").pipe(
    Flag.withDescription(
      "Name of the [remotes.*] block to write into, overriding the block config pull would otherwise reuse or create.",
    ),
    Flag.optional,
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Show what would be written without touching the config file."),
    // Without an explicit default, a boolean flag is required by the parser.
    Flag.withDefault(false),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription("Write even when the project config file has uncommitted changes in git."),
    Flag.withDefault(false),
  ),
} as const;

export type ConfigPullFlags = CliCommand.Command.Config.Infer<typeof config>;

const configPullHandler = (flags: ConfigPullFlags) =>
  configPull(flags).pipe(
    // --remote-label is free-form user text and is never safe to log.
    withCommandTelemetry({
      flags,
      // The handler rejects every -o/--output value itself, so the full global choice set is
      // declared "allowed" here rather than gated by this wrapper.
      outputFormats: GLOBAL_OUTPUT_FORMATS,
    }),
    withJsonErrorHandling,
  );

export const configPullCommand = Command.make("pull", config).pipe(
  withSearchHints({
    intents: [
      "download hosted project settings into config file",
      "sync remote settings to local config",
      "import hosted project settings into config.toml",
    ],
    keywords: ["fetch settings", "remotes"],
  }),
  withSidebar({ title: "Pull remote config into supabase/config.toml" }),
  Command.withDescription(
    "Writes configuration from a remote project or branch into the project config file. Prompts for confirmation before writing on an interactive TTY, unless --yes is set; --output-format json|stream-json skips the prompt entirely and takes its default answer, while a non-interactive text run still prints the prompt to stderr and reads one line from piped stdin (y/yes/n/no honored, empty takes the default, anything else declines) — use --dry-run to preview first.",
  ),
  Command.withShortDescription("Pull remote config into the project config file"),
  Command.withExamples([
    {
      command: "supabase config pull",
      description: "Pull from the linked project into the config root",
    },
    {
      command: "supabase config pull --remote=staging",
      description: "Pull from the 'staging' branch into remotes.staging",
    },
    {
      command: "supabase config pull --dry-run",
      description: "Preview the changes without writing the config file",
    },
  ]),
  withPermissions(
    compose(
      branchResolution,
      projectRefPicker,
      configPullRun,
      { operations: [], noApiEffectFlags: ["remote-label", "dry-run", "force"] },
      linkedProjectCache,
    ),
  ),
  Command.withHandler(configPullHandler),
  // `stdinLayer`: the apply confirmation reads piped stdin via `promptYesNo`
  // on a non-TTY stdin.
  Command.provide(Layer.mergeAll(managementApiRuntimeLayer(["config", "pull"]), stdinLayer)),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact({
    default: "destructive",
    when: [
      { flag: "dry-run", impact: "read" },
      { flag: "force", impact: "destructive" },
    ],
  }),
);
