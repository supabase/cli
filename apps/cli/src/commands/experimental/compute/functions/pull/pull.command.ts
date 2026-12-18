import { Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../../../command-internal/command-permissions/model.ts";
import { identityStitchLayer } from "../../../../../command-internal/identity-stitch.ts";
import { lazyManagementApiRuntimeLayer } from "../../../../../command-internal/management-api-runtime.layer.ts";
import { branchResolution } from "../../../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../../../command-internal/target/target-flags.ts";
import { withTargetPolicy } from "../../../../../command-internal/target/target-policy.ts";
import { withCliConfigFlags } from "../../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../../config/cli-config-values.layer.ts";
import { projectRefPicker } from "../../../../../config/project-ref.layer.ts";
import { functionsDownload as functionsDownloadCalls } from "../../../../../shared/functions/download.ts";
import { withJsonErrorHandling } from "../../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../../telemetry/command-telemetry.ts";
import { linkedProjectCache } from "../../../../../telemetry/linked-project-cache.layer.ts";
import { computeFunctionsPull } from "./pull.handler.ts";

const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription("Functions compute to pull into, created by `compute functions new`."),
  ),
  function: Flag.String("function").pipe(
    Flag.atLeast(0),
    Flag.withMetavar("SLUG"),
    Flag.withDescription(
      "Pull only this deployed function; repeat for several. The value is always a function slug, so a function deployed as `all` is selectable. Without it, a terminal asks which functions to pull and other callers pull them all.",
    ),
  ),
  force: Flag.Boolean("force").pipe(
    Flag.withDescription(
      "Replace functions the compute already holds with the deployed version, discarding local edits to them. Without it, those functions are skipped.",
    ),
    Flag.withDefault(false),
  ),
  ...projectTargetFlags(),
} as const;

export type ComputeFunctionsPullFlags = CliCommand.Command.Config.Infer<typeof config>;

const computeFunctionsPullRuntimeLayer = lazyManagementApiRuntimeLayer([
  "compute",
  "functions",
  "pull",
]).pipe(Layer.provide(identityStitchLayer));

export const computeFunctionsPullCommand = Command.make("pull", config).pipe(
  Command.withDescription(
    "Download deployed Edge Functions into an existing functions compute and add them to its `functions.json`. Functions the compute already holds are skipped unless `--force` is passed, so local edits are never replaced by accident. Nothing is deployed.",
  ),
  Command.withShortDescription("Pull Edge Functions into a functions compute"),
  Command.withExamples([
    {
      command: "supabase compute functions pull api",
      description: "Pick which deployed functions to add to the `api` compute",
    },
    {
      command: "supabase compute functions pull api --function checkout",
      description: "Add the `checkout` function to the `api` compute",
    },
    {
      command: "supabase compute functions pull api --function checkout --force",
      description: "Replace the local `checkout` function with the deployed version",
    },
  ]),
  withPermissions(
    compose(
      { operations: [], noApiEffectFlags: ["function", "force"] },
      functionsDownloadCalls,
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  Command.withHandler((flags) =>
    computeFunctionsPull(flags).pipe(
      withCommandTelemetry({ flags, config }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(computeFunctionsPullRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "none" }),
);
