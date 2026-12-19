import { Command } from "effect/cli";
import { withSearchHints } from "../../../command-internal/search-hints.ts";
import { envListCommand } from "./list/list.command.ts";
import { envSetCommand } from "./set/set.command.ts";
import { envUnsetCommand } from "./unset/unset.command.ts";

export const envCommand = Command.make("env").pipe(
  withSearchHints({
    intents: [
      "manage secrets and variables for my production or development environment",
      "set values that branches receive when they deploy",
    ],
    keywords: ["environment variables", "branching", "staging"],
  }),
  Command.withDescription(
    "Manage the secrets and variables of a project's environments (experimental). Branches receive the values of their environment when they deploy. This command is unstable and may change without notice.",
  ),
  Command.withShortDescription("Manage environment secrets and variables (experimental)"),
  Command.withSubcommands([envListCommand, envSetCommand, envUnsetCommand]),
);
