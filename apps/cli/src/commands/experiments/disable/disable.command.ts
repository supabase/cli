import { Argument, Command } from "effect/cli";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { EXPERIMENTAL_FEATURES } from "../../../shared/config/experimental-feature.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { experimentsRuntimeLayer } from "../experiments.layer.ts";
import { setExperiment } from "../experiments.shared.ts";

const config = {
  experiment: Argument.Literals("experiment", EXPERIMENTAL_FEATURES).pipe(
    Argument.withDescription("Experiment to disable."),
  ),
} as const;

export const experimentsDisableCommand = Command.make("disable", config).pipe(
  Command.withDescription(
    "Disable an experiment for this project by setting `enabled = false` under `[experimental.<experiment>]` in the project config.",
  ),
  Command.withShortDescription("Disable an experiment"),
  Command.withExamples([
    {
      command: "supabase experiments disable compute",
      description: "Disable the compute commands",
    },
  ]),
  withPermissions({ operations: [] }),
  Command.withHandler((flags) =>
    setExperiment(flags.experiment, false).pipe(
      withCommandTelemetry({ flags }),
      withJsonErrorHandling,
    ),
  ),
  Command.provide(experimentsRuntimeLayer(["experiments", "disable"])),
  withTargetPolicy({
    group: "local-only",
    consent: "none",
    consentExemptReason: "changes only the local project config",
  }),
);
