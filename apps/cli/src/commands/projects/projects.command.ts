import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { projectsListCommand } from "./list/list.command.ts";
import { projectsCreateCommand } from "./create/create.command.ts";
import { projectsApiKeysCommand } from "./api-keys/api-keys.command.ts";
import { projectsDeleteCommand } from "./delete/delete.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const projectsCommand = Command.make("projects").pipe(
  withSearchHints({
    intents: ["create, list or delete hosted projects", "see all my projects"],
    keywords: [],
  }),
  withSidebar({ category: "projects" }),
  Command.withDescription("Manage Supabase projects."),
  Command.withShortDescription("Manage projects"),
  Command.withSubcommands([
    projectsListCommand,
    projectsCreateCommand,
    projectsApiKeysCommand,
    projectsDeleteCommand,
  ]),
);
