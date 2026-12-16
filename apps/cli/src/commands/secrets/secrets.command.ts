import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { secretsListCommand } from "./list/list.command.ts";
import { secretsSetCommand } from "./set/set.command.ts";
import { secretsUnsetCommand } from "./unset/unset.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const secretsCommand = Command.make("secrets").pipe(
  withSearchHints({
    intents: [
      "set environment variables for edge functions",
      "store credentials for the hosted project",
      "configure function env vars",
    ],
    keywords: ["env", "environment variables"],
  }),
  withSidebar({ category: "secrets", title: "Manage secrets" }),
  Command.withDescription("Manage Supabase secrets."),
  Command.withShortDescription("Manage Supabase secrets"),
  Command.withSubcommands([secretsListCommand, secretsSetCommand, secretsUnsetCommand]),
);
