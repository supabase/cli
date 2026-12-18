import { Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";
import { withPermissions } from "../../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { debugLoggerLayer } from "../../../../command-internal/debug-logger.layer.ts";
import { withTargetPolicy } from "../../../../command-internal/target/target-policy.ts";
import { withCliConfigFlags } from "../../../../config/cli-config-flags.ts";
import { cliConfigValuesLayer } from "../../../../config/cli-config-values.layer.ts";
import { commandSettingsLayer } from "../../../../config/command-settings.layer.ts";
import { withJsonErrorHandling } from "../../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../../shared/runtime/command-runtime.layer.ts";
import { withCommandTelemetry } from "../../../../telemetry/command-telemetry.ts";
import { telemetryStateLayer } from "../../../../telemetry/telemetry-state.layer.ts";
import { computeMigrateFunctions } from "./migrate-functions.handler.ts";

const config = {
  functionNames: Argument.String("Function name").pipe(
    Argument.withDescription(
      "Names of the Edge Functions to move to Compute. If you omit the names, the command moves every enabled Edge Function.",
    ),
    Argument.variadic(),
  ),
  dryRun: Flag.Boolean("dry-run").pipe(
    Flag.withDescription("Print what would change without changing anything."),
    Flag.withDefault(false),
  ),
} as const;

export type ComputeMigrateFunctionsFlags = CliCommand.Command.Config.Infer<typeof config>;

const runtimeLayer = Layer.mergeAll(
  commandSettingsLayer.pipe(Layer.provide(debugLoggerLayer)),
  telemetryStateLayer,
  commandRuntimeLayer(["compute", "migrate-functions"]),
);

export const computeMigrateFunctionsCommand = Command.make("migrate-functions", config).pipe(
  Command.withDescription(
    "Move Functions from `supabase/functions` to `supabase/compute`, and their `functions.<slug>` config entries to `compute.<slug>` on the functions runtime. The command copies shared imports from `supabase/functions` while other Functions remain there. After the last Function moves, the command moves those files too. Nothing is deployed.",
  ),
  Command.withShortDescription("Move Functions to Compute locally"),
  Command.withExamples([
    {
      command: "supabase compute migrate-functions",
      description: "Move every enabled function to supabase/compute",
    },
    {
      command: "supabase compute migrate-functions hello",
      description: "Move supabase/functions/hello to supabase/compute/hello",
    },
    {
      command: "supabase compute migrate-functions hello stripe-webhook --dry-run",
      description: "Print what moving two functions would change",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["dry-run"] }),
  Command.withHandler((flags) =>
    computeMigrateFunctions(flags).pipe(
      withCommandTelemetry({ flags, config }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(runtimeLayer),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({ group: "local-only", consent: "none" }),
);
