import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { orgsCreateCommand } from "./create/create.command.ts";
import { orgsListCommand } from "./list/list.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

// There is no Long description, so the Short string is reused for both the subcommand
// summary and the `supabase orgs --help` long description. No trailing
// period.
export const orgsCommand = Command.make("orgs").pipe(
  withSearchHints({
    intents: ["create or list my organizations", "see which orgs I belong to"],
    keywords: ["organization", "org"],
  }),
  withSidebar({ category: "organizations", title: "Manage organizations" }),
  Command.withDescription("Manage Supabase organizations"),
  Command.withShortDescription("Manage Supabase organizations"),
  Command.withSubcommands([orgsListCommand, orgsCreateCommand]),
);
