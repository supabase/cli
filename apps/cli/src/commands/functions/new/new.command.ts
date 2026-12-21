import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Effect, Layer, Schema } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withManagedHandler } from "../../../command-internal/command-executor.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { stdinLayer } from "../../../shared/runtime/stdin.layer.ts";
import { commandSettingsLayer } from "../../../config/command-settings.layer.ts";
import { debugLoggerLayer } from "../../../command-internal/debug-logger.layer.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import { LinkedProjectCache } from "../../../telemetry/linked-project-cache.service.ts";
import { functionsNew } from "./new.handler.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const AUTH_MODE_VALUES = ["none", "apikey", "user"] as const;

const config = {
  functionName: Argument.String("Function name").pipe(
    Argument.withDescription("Name of the Function to create."),
  ),
  auth: Flag.Literals("auth", AUTH_MODE_VALUES).pipe(
    Flag.withDescription("use a specific auth mode"),
    Flag.withDefault("apikey" as const),
  ),
} as const;

export type FunctionsNewFlags = CliCommand.Command.Config.Infer<typeof config>;

const cliSettings = commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer));

const functionsNewRuntimeLayer = Layer.mergeAll(
  cliSettings,
  telemetryStateLayer,
  commandRuntimeLayer(["functions", "new"]),
  Layer.succeed(LinkedProjectCache, { cache: () => Effect.void }),
);

export const newExecution = {
  config,
  handler: functionsNew,
  output: Schema.Struct({
    path: Schema.String,
    function_name: Schema.String,
    auth: Schema.Literals(AUTH_MODE_VALUES),
    message: Schema.Literal(""),
  }),
};

export const functionsNewCommand = Command.make("new", config).pipe(
  withSearchHints({
    intents: [
      "scaffold a new edge function",
      "start writing a new serverless function",
      "generate boilerplate for a function",
    ],
    keywords: ["scaffold", "boilerplate", "create function"],
  }),
  withSidebar({ title: "Create a function" }),
  Command.withDescription("Create a new Function locally."),
  Command.withShortDescription("Create a new Function locally"),
  withPermissions({ operations: [], noApiEffectFlags: ["auth"] }),
  withManagedHandler({
    ...newExecution,
    runtime: { required: stdinLayer, completion: functionsNewRuntimeLayer },
  }),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("destructive"),
);
