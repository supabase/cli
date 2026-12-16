import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { feedbackAddCommand } from "./add/add.command.ts";
import { feedbackDeleteCommand } from "./delete/delete.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const feedbackCommand = Command.make("feedback").pipe(
  withSearchHints({
    intents: [
      "tell the Supabase team what I think of the CLI",
      "share a suggestion or complaint with the Supabase team",
      "send a quick comment about the CLI",
    ],
    keywords: ["suggestion", "complaint"],
  }),
  withSidebar({ category: "feedback" }),
  Command.withDescription("Send feedback about the Supabase CLI to the Supabase team."),
  Command.withShortDescription("Send feedback to the Supabase team"),
  Command.withSubcommands([feedbackAddCommand, feedbackDeleteCommand]),
);
