import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { branchesListCommand } from "./list/list.command.ts";
import { branchesCreateCommand } from "./create/create.command.ts";
import { branchesGetCommand } from "./get/get.command.ts";
import { branchesUpdateCommand } from "./update/update.command.ts";
import { branchesPauseCommand } from "./pause/pause.command.ts";
import { branchesUnpauseCommand } from "./unpause/unpause.command.ts";
import { branchesDeleteCommand } from "./delete/delete.command.ts";
import { branchesDisableCommand } from "./disable/disable.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const branchesCommand = Command.make("branches").pipe(
  withSearchHints({
    intents: [
      "work with isolated preview environments of the project",
      "git-based database branching",
    ],
    keywords: ["preview", "environments"],
  }),
  withSidebar({ category: "branches" }),
  Command.withDescription("Manage Supabase preview branches."),
  Command.withShortDescription("Manage preview branches"),
  Command.withSubcommands([
    branchesListCommand,
    branchesCreateCommand,
    branchesGetCommand,
    branchesUpdateCommand,
    branchesPauseCommand,
    branchesUnpauseCommand,
    branchesDeleteCommand,
    branchesDisableCommand.pipe(Command.unlisted),
  ]),
);
