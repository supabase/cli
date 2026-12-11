import { Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { debugLoggerLayer } from "../../../../../command-internal/debug-logger.layer.ts";
import { withTargetPolicy } from "../../../../../command-internal/target/target-policy.ts";
import { withCliConfigFlags } from "../../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../../config/cli-config-values.layer.ts";
import { commandSettingsLayer } from "../../../../../config/command-settings.layer.ts";
import { commandRuntimeLayer } from "../../../../../shared/runtime/command-runtime.layer.ts";
import { withJsonErrorHandling } from "../../../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../../../telemetry/command-telemetry.ts";
import { telemetryStateLayer } from "../../../../../telemetry/telemetry-state.layer.ts";
import { computeFunctionsDelete } from "./delete.handler.ts";

// No local `--yes`: it is a root persistent flag read through `resolveYes`.
const config = {
  name: Argument.String("name").pipe(
    Argument.withDescription(
      "Functions compute to remove functions from, created by `compute functions new`.",
    ),
  ),
  function: Flag.String("function").pipe(
    Flag.atLeast(0),
    Flag.withMetavar("SLUG"),
    Flag.withDescription(
      "Remove this function; repeat for several. A terminal is asked which functions to remove when none are given, and other callers must name them.",
    ),
  ),
} as const;

export type ComputeFunctionsDeleteFlags = CliCommand.Command.Config.Infer<typeof config>;

/** Local disk only: no Management API, so no platform stack is built. */
const computeFunctionsDeleteRuntimeLayer = Layer.mergeAll(
  commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer)),
  telemetryStateLayer,
  commandRuntimeLayer(["compute", "functions", "delete"]),
);

export const computeFunctionsDeleteCommand = Command.make("delete", config).pipe(
  Command.withDescription(
    "Remove functions from a functions compute: deletes their directories under `functions/`, drops them from `functions.json` and removes the import scopes generated for them. Local only; a deployed compute keeps serving them until the next `compute push`. Edits you made to those functions are lost.",
  ),
  Command.withShortDescription("Remove functions from a functions compute"),
  Command.withExamples([
    {
      command: "supabase compute functions delete api",
      description: "Pick which functions to remove from the `api` compute",
    },
    {
      command: "supabase compute functions delete api --function checkout --yes",
      description: "Remove the `checkout` function without the confirmation prompt",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["function"] }),
  Command.withHandler((flags) =>
    computeFunctionsDelete(flags).pipe(
      withCommandTelemetry({ flags, config }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(computeFunctionsDeleteRuntimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
);
