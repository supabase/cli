import { Layer } from "effect";
import { commandProjectLayer } from "../../../command-internal/command-project.service.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { configFlagValidation, configHooks, configOutput } from "../config.delivery.ts";
import type * as CliCommand from "effect/cli/Command";
import { Command, Flag } from "effect/cli";

import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import { configDiff } from "./diff.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...projectTargetFlags(),
  exitCode: Flag.Boolean("exit-code").pipe(
    Flag.withDescription(
      "Exit with status 2 when any difference is found (errors keep exiting 1).",
    ),
    // Boolean flags are required by the parser without an explicit default, which would break
    // plain `supabase config diff` with a missing-required-flag error.
    Flag.withDefault(false),
  ),
} as const;

export type ConfigDiffFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtime = managementApiRuntime(["config", "diff"]);
export const configDiffDelivery = {
  config,
  handler: configDiff,
  output: configOutput.diff,
  hooks: configHooks,
};

export const configDiffCommand = Command.make("diff", config).pipe(
  withSearchHints({
    intents: [
      "see what differs between local config and hosted project",
      "preview config changes before pushing",
      "check config drift",
    ],
    keywords: ["drift", "compare"],
  }),
  Command.withDescription(
    "Shows configuration differences between the project config file and a remote project or branch. Read-only: never modifies local or remote configuration.",
  ),
  Command.withShortDescription("Diff local config against a remote project"),
  Command.withExamples([
    {
      command: "supabase config diff",
      description: "Diff against the linked project",
    },
    {
      command: "supabase config diff --exit-code --remote=staging",
      description: "Diff against the 'staging' branch, exiting 2 on drift",
    },
  ]),
  withPermissions(
    compose(
      branchResolution,
      projectRefPicker,
      {
        operations: [{ operationId: "v2-get-project-config", kind: "required" }],
        noApiEffectFlags: ["exit-code"],
      },
      linkedProjectCache,
    ),
  ),
  withManagedHandler({
    ...configDiffDelivery,
    runtime: {
      required: runtime.required,
      completion: commandProjectLayer.pipe(Layer.provideMerge(runtime.completion)),
    },
  }),
  Command.provide(configFlagValidation, { local: true }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "none" }),
  withImpact("read"),
);
