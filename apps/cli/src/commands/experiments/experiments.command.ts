import { Command } from "effect/cli";

import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { experimentsDisableCommand } from "./disable/disable.command.ts";
import { experimentsEnableCommand } from "./enable/enable.command.ts";
import { experimentsListCommand } from "./list/list.command.ts";

export const experimentsCommand = Command.make("experiments").pipe(
  withSidebar({ category: "config", title: "Manage experiments" }),
  Command.withDescription(
    "Opt this project in or out of experimental command families. The setting is written to the project config, so it is shared with everyone who uses the project.",
  ),
  Command.withShortDescription("Manage experiments"),
  Command.withSubcommands([
    experimentsEnableCommand,
    experimentsDisableCommand,
    experimentsListCommand,
  ]),
);
