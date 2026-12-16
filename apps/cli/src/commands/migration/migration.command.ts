import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { migrationListCommand } from "./list/list.command.ts";
import { migrationNewCommand } from "./new/new.command.ts";
import { migrationRepairCommand } from "./repair/repair.command.ts";
import { migrationSquashCommand } from "./squash/squash.command.ts";
import { migrationUpCommand } from "./up/up.command.ts";
import { migrationDownCommand } from "./down/down.command.ts";
import { migrationFetchCommand } from "./fetch/fetch.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const migrationCommand = Command.make("migration").pipe(
  withSearchHints({
    intents: [
      "track the history of database changes",
      "apply, list or fix schema change scripts",
      "work with versioned sql files for the database",
    ],
    keywords: ["migrate", "migrations"],
  }),
  withSidebar({ category: "migrations", title: "Manage database migrations" }),
  Command.withDescription("Manage database migration scripts."),
  Command.withShortDescription("Manage database migration scripts"),
  Command.withAlias("migrations"),
  Command.withSubcommands([
    migrationListCommand,
    migrationNewCommand,
    migrationRepairCommand,
    migrationSquashCommand,
    migrationUpCommand,
    migrationDownCommand,
    migrationFetchCommand,
  ]),
);
