import { Command } from "effect/cli";

import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { skillDisplayCommand } from "./display/display.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const skillCommand = Command.make("skill").pipe(
  withSearchHints({
    intents: [
      "agent instructions for using the Supabase CLI",
      "guidance for AI coding assistants",
      "teach my AI agent how to use this CLI",
    ],
    keywords: ["ai agent", "llm"],
  }),
  withSidebar({ category: "general", title: "Agent skill guidance" }),
  Command.withDescription("Agent skill guidance for the installed Supabase CLI version."),
  Command.withShortDescription("Agent skill guidance for this CLI"),
  Command.withSubcommands([skillDisplayCommand]),
);
