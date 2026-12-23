import { Command } from "effect/cli";

import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { withSearchHints } from "../../command-internal/search-hints.ts";
import { helpSearchCommand } from "./search/search.command.ts";

export const helpCommand = Command.make("help").pipe(
  withSearchHints({
    intents: ["get help using the CLI", "find my way around the commands"],
    keywords: ["usage", "guide"],
  }),
  withSidebar({ category: "general", title: "Get help with commands" }),
  Command.withDescription("Get help with Supabase CLI commands."),
  Command.withShortDescription("Get help with commands"),
  Command.withSubcommands([helpSearchCommand]),
);
