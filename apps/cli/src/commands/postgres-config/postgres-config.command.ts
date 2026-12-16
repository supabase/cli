import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { postgresConfigDeleteCommand } from "./delete/delete.command.ts";
import { postgresConfigGetCommand } from "./get/get.command.ts";
import { postgresConfigUpdateCommand } from "./update/update.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const postgresConfigCommand = Command.make("postgres-config").pipe(
  withSearchHints({
    intents: [
      "tune postgres parameters on hosted project",
      "change postgresql settings like max_connections or work_mem",
      "database server configuration",
    ],
    keywords: ["postgresql.conf", "gucs", "pg settings"],
  }),
  withSidebar({ category: "postgres-config", title: "Manage Postgres configurations" }),
  Command.withDescription("Manage Postgres database config."),
  Command.withShortDescription("Manage Postgres database config"),
  Command.withSubcommands([
    postgresConfigGetCommand,
    postgresConfigUpdateCommand,
    postgresConfigDeleteCommand,
  ]),
);
