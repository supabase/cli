import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { vanitySubdomainsActivateCommand } from "./activate/activate.command.ts";
import { vanitySubdomainsCheckAvailabilityCommand } from "./check-availability/check-availability.command.ts";
import { vanitySubdomainsDeleteCommand } from "./delete/delete.command.ts";
import { vanitySubdomainsGetCommand } from "./get/get.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const vanitySubdomainsCommand = Command.make("vanity-subdomains").pipe(
  withSearchHints({
    intents: [
      "get a short friendly project URL under supabase.co",
      "rename the project subdomain instead of the random project ref",
      "pick a custom name for my project URL without owning a domain",
    ],
    keywords: ["vanity url", "subdomain"],
  }),
  withSidebar({ category: "vanity-subdomains" }),
  Command.withDescription("Manage vanity subdomains for Supabase projects."),
  Command.withShortDescription("Manage vanity subdomains"),
  Command.withSubcommands([
    vanitySubdomainsGetCommand,
    vanitySubdomainsCheckAvailabilityCommand,
    vanitySubdomainsActivateCommand,
    vanitySubdomainsDeleteCommand,
  ]),
);
