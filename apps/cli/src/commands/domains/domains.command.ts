import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { domainsActivateCommand } from "./activate/activate.command.ts";
import { domainsCreateCommand } from "./create/create.command.ts";
import { domainsDeleteCommand } from "./delete/delete.command.ts";
import { domainsGetCommand } from "./get/get.command.ts";
import { domainsReverifyCommand } from "./reverify/reverify.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const domainsCommand = Command.make("domains").pipe(
  withSearchHints({
    intents: [
      "use my own domain for the project API",
      "point a custom hostname at my project",
      "brand the API and auth URL with my company domain",
      "set up a CNAME for my project",
    ],
    keywords: ["cname", "custom hostname", "dns"],
  }),
  withSidebar({ category: "custom-domains", title: "Manage custom domains" }),
  Command.withDescription(
    "Manage custom domain names for Supabase projects. Use of custom domains and vanity subdomains is mutually exclusive.",
  ),
  Command.withShortDescription("Manage custom domain names for Supabase projects"),
  Command.withSubcommands([
    domainsCreateCommand,
    domainsGetCommand,
    domainsReverifyCommand,
    domainsActivateCommand,
    domainsDeleteCommand,
  ]),
);
