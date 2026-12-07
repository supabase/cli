import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Effect, Layer, Option, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { projectRefPicker } from "../../../config/project-ref.layer.ts";
import { linkedProjectCache } from "../../../telemetry/linked-project-cache.layer.ts";
import { functionsDownload as functionsDownloadCalls } from "../../../shared/functions/download.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { managementApiRuntime } from "../../../command-internal/management-api-runtime.layer.ts";
import {
  CommandExecutor,
  makeManagedCommand,
  withManagedDispatch,
  type CommandUX,
} from "../../../command-internal/command-executor.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { RemovedSurfaceError } from "../../../command-internal/removed-command.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { functionsDownload, resolveDownloadProject } from "./download.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { projectTargetFlags } from "../../../command-internal/target/target-flags.ts";

const config = {
  functionName: Argument.String("Function name").pipe(
    Argument.withDescription("Name of the Function to download. Downloads all if omitted."),
    Argument.optional,
  ),
  ...projectTargetFlags(),
  useApi: Flag.Boolean("use-api").pipe(
    Flag.withDescription("Unbundle functions server-side without using Docker."),
    Flag.withDefault(false),
  ),
  useDocker: Flag.Boolean("use-docker").pipe(
    Flag.withDescription("Use Docker to unbundle functions locally."),
    Flag.withDefault(true),
    Flag.withHidden,
  ),
  // Kept parsed (and hidden) only so using it produces an actionable removal error instead of
  // an unknown-flag parse error; see `functionsDownloadLegacyBundleHandler`.
  legacyBundle: Flag.Boolean("legacy-bundle").pipe(
    Flag.withDescription("Removed: use --use-api instead."),
    Flag.optional,
    Flag.withHidden,
  ),
} as const;

export type FunctionsDownloadFlags = CliCommand.Command.Config.Infer<typeof config>;

export const downloadExecution = {
  resolveProject: resolveDownloadProject,
  handler: functionsDownload,
  output: Schema.Struct({
    function_slugs: Schema.Array(Schema.String),
    project_ref: Schema.String,
    message: Schema.String,
  }),
  hooks: {
    onResultReady: (
      { output, hookData }: Effect.Success<ReturnType<typeof functionsDownload>>,
      { ux }: { ux: Pick<typeof CommandUX.Service, "writeStderrLine"> },
    ) => {
      const summary = hookData.empty
        ? `No functions found in project  ${output.project_ref}`
        : hookData.all
          ? `Successfully downloaded all functions from project ${output.project_ref}`
          : undefined;
      return summary === undefined
        ? Effect.void
        : ux.writeStderrLine(summary, { suppressInMachineMode: true });
    },
  },
};

const COMMAND_PATH = ["functions", "download"];
const managementApi = managementApiRuntime(COMMAND_PATH);
const removedFlagLayer = Layer.mergeAll(
  commandRuntimeLayer(COMMAND_PATH),
  telemetryStateLayer,
  Layer.succeed(LinkedProjectCache, { cache: () => Effect.void }),
);

// Rejected on a credential-free runtime: `managementApiRuntimeLayer` resolves the access token
// eagerly, so building it first would fail with a login error before the removal message.
const functionsDownloadLegacyBundleHandler = (flags: FunctionsDownloadFlags) => {
  const slug = Option.getOrElse(flags.functionName, () => "<slug>");
  return CommandExecutor.use((executor) =>
    executor.run(
      {
        owner: "executor",
        output: Schema.Never,
        handler: () =>
          Effect.fail(
            new RemovedSurfaceError({
              message: "--legacy-bundle was removed.",
              kind: "flag",
              suggestion: `Retry with \`supabase functions download --use-api ${slug}\` to unbundle server-side without Docker. If that also fails and the Function was deployed with a CLI older than 1.120.0, redeploy it with the current CLI.`,
            }),
          ),
      },
      flags,
      Layer.empty,
    ),
  ).pipe(Effect.provide(removedFlagLayer));
};

export const functionsDownloadCommand = makeManagedCommand("download", config).pipe(
  withSidebar({ title: "Download a function" }),
  Command.withDescription(
    "Download the source code for a Function from the linked Supabase project. If no function name is provided, downloads all functions.",
  ),
  Command.withShortDescription("Download a Function from Supabase"),
  Command.withExamples([
    {
      command: "supabase functions download hello-world",
      description: "Download a single function from the linked project",
    },
    {
      command: "supabase functions download --remote=abcdefghijklmnopqrst",
      description: "Download all functions from a specific project",
    },
  ]),
  withPermissions(
    compose(
      {
        operations: [],
        noApiEffectFlags: ["use-api", "use-docker", "legacy-bundle"],
      },
      functionsDownloadCalls,
      projectRefPicker,
      linkedProjectCache,
      branchResolution,
    ),
  ),
  withManagedDispatch(
    Effect.fnUntraced(function* (flags: FunctionsDownloadFlags) {
      if (Option.isSome(flags.legacyBundle))
        return yield* functionsDownloadLegacyBundleHandler(flags);
      return yield* CommandExecutor.use((executor) =>
        executor.run({ owner: "executor", ...downloadExecution }, flags, managementApi.required),
      ).pipe(Effect.provide(managementApi.completion));
    }),
  ),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "hosted", consent: "none" }),
);
