import { withSidebar } from "../../../command-internal/command-sidebar.ts";
import { Layer } from "effect";
import { Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import { compose } from "../../../command-internal/command-permissions/model.ts";
import { dbConfig } from "../../../command-internal/db-config.layer.ts";
import { withJsonErrorHandling } from "../../../shared/output/json-error-handling.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { withCommandTelemetry } from "../../../telemetry/command-telemetry.ts";
import { inspectReport } from "./report.handler.ts";
import { inspectBaseLayer } from "../inspect.layers.ts";
import { cliConfigValuesLayer } from "../../../config/cli-config-values.layer.ts";
import { withCliConfigFlags } from "../../../config/cli-config-flags.ts";
import { branchResolution } from "../../../command-internal/target/branch-resolution.ts";
import { targetFlags } from "../../../command-internal/target/target-flags.ts";
import { withImpact } from "../../../command-internal/command-impact.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";

const config = {
  ...targetFlags({ subject: "database", dbUrl: true }),
  outputDir: Flag.String("output-dir").pipe(
    Flag.withDescription("Path to save CSV files in."),
    Flag.withDefault("."),
  ),
} as const;

export type InspectReportFlags = CliCommand.Command.Config.Infer<typeof config>;

export const inspectReportCommand = Command.make("report", config).pipe(
  withSearchHints({
    intents: [
      "export all database diagnostics to csv files",
      "export the inspect checks to CSV at once",
      "save a full database health report",
    ],
    keywords: ["csv", "export"],
  }),
  withSidebar({ title: "Inspect all database statistics and save output" }),
  Command.withDescription(
    "Generate a CSV output for all inspect commands. It reports on the local database by default; pass --remote for the linked project, or --remote=<ref|branch|url> for another database.",
  ),
  Command.withShortDescription("Generate a CSV output for all inspect commands"),
  withPermissions(
    compose({ operations: [], noApiEffectFlags: ["output-dir"] }, dbConfig, branchResolution),
  ),
  Command.withHandler((flags) =>
    inspectReport(flags).pipe(withCommandTelemetry({ flags, config }), withJsonErrorHandling),
  ),
  Command.provide(Layer.merge(inspectBaseLayer, commandRuntimeLayer(["inspect", "report"]))),
  Command.provide(cliConfigValuesLayer),
  withCliConfigFlags(config),
  withTargetPolicy({
    group: "selectable",
    consent: "none",
    consentExemptReason: "reads the target and writes only local report files",
  }),
  withImpact("destructive"),
);
