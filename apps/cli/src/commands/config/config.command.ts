import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { configConvertCommand } from "./convert/convert.command.ts";
import { configDiffCommand } from "./diff/diff.command.ts";
import { configPullCommand } from "./pull/pull.command.ts";
import { configPushCommand } from "./push/push.command.ts";
import { configValidateCommand } from "./validate/validate.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const configCommand = Command.make("config").pipe(
  withSearchHints({
    intents: [
      "edit config.toml settings",
      "sync project settings between local file and hosted project",
      "settings as code",
    ],
    keywords: ["config.toml", "config.jsonc"],
  }),
  withSidebar({ category: "config" }),
  Command.withDescription("Manage Supabase project configurations."),
  Command.withShortDescription("Manage project configurations"),
  Command.withSubcommands([
    configConvertCommand,
    configDiffCommand,
    configPullCommand,
    configPushCommand,
    configValidateCommand,
  ]),
);
