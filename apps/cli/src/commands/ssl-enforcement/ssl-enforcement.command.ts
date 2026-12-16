import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { sslEnforcementGetCommand } from "./get/get.command.ts";
import { sslEnforcementUpdateCommand } from "./update/update.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const sslEnforcementCommand = Command.make("ssl-enforcement").pipe(
  withSearchHints({
    intents: [
      "require encrypted connections to the database",
      "force TLS for Postgres clients",
      "reject non-SSL database connections",
    ],
    keywords: ["tls", "require ssl"],
  }),
  withSidebar({ category: "ssl-enforcement", title: "Manage SSL enforcement configurations" }),
  Command.withDescription("Manage SSL enforcement configuration."),
  Command.withShortDescription("Manage SSL enforcement"),
  Command.withSubcommands([sslEnforcementGetCommand, sslEnforcementUpdateCommand]),
);
