import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { snippetsListCommand } from "./list/list.command.ts";
import { snippetsDownloadCommand } from "./download/download.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const snippetsCommand = Command.make("snippets").pipe(
  withSearchHints({
    intents: [
      "work with SQL saved in the dashboard SQL editor",
      "get my saved SQL snippets",
      "reuse dashboard queries locally",
    ],
    keywords: ["saved queries"],
  }),
  withSidebar({ category: "sql-snippets" }),
  Command.withDescription("Manage Supabase SQL snippets."),
  Command.withShortDescription("Manage Supabase SQL snippets"),
  Command.withSubcommands([snippetsListCommand, snippetsDownloadCommand]),
);
