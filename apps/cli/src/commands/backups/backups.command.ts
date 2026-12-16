import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { backupsListCommand } from "./list/list.command.ts";
import { backupsRestoreCommand } from "./restore/restore.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const backupsCommand = Command.make("backups").pipe(
  withSearchHints({
    intents: [
      "recover or inspect saved copies of the hosted database",
      "disaster recovery and point in time recovery",
      "database backups for the hosted project",
    ],
    keywords: ["backup", "pitr", "recovery"],
  }),
  withSidebar({ category: "backups", title: "Manage physical backups" }),
  Command.withDescription("Manage Supabase physical backups."),
  Command.withShortDescription("Manage Supabase physical backups"),
  Command.withSubcommands([backupsListCommand, backupsRestoreCommand]),
);
