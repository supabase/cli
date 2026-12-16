import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { telemetryDisableCommand } from "./disable/disable.command.ts";
import { telemetryEnableCommand } from "./enable/enable.command.ts";
import { telemetryStatusCommand } from "./status/status.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const telemetryCommand = Command.make("telemetry").pipe(
  withSearchHints({
    intents: ["control what usage data the CLI sends", "opt in or out of analytics"],
    keywords: ["analytics", "tracking", "opt out", "do not track"],
  }),
  withSidebar({ category: "telemetry", title: "Manage CLI telemetry settings" }),
  Command.withDescription("Manage CLI telemetry settings."),
  Command.withShortDescription("Manage telemetry"),
  Command.withSubcommands([
    telemetryEnableCommand,
    telemetryDisableCommand,
    telemetryStatusCommand,
  ]),
);
