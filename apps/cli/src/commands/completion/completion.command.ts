import { withSidebar } from "../../command-internal/command-sidebar.ts";
import { Command } from "effect/cli";
import { completionBashCommand } from "./bash/bash.command.ts";
import { completionFishCommand } from "./fish/fish.command.ts";
import { completionPowershellCommand } from "./powershell/powershell.command.ts";
import { completionZshCommand } from "./zsh/zsh.command.ts";
import { withSearchHints } from "../../command-search/surface/search-hints.ts";

export const completionCommand = Command.make("completion").pipe(
  withSearchHints({
    intents: [
      "tab completion in my shell",
      "autocomplete command names and flags",
      "set up shell completions",
    ],
    keywords: ["autocomplete", "tab complete", "shell"],
  }),
  withSidebar({ category: "autocompletion-scripts", title: "Generate autocompletion scripts" }),
  Command.withDescription(
    "Generate the autocompletion script for supabase for the specified shell.\n" +
      "See each sub-command's help for details on how to use the generated script.",
  ),
  Command.withShortDescription("Generate the autocompletion script for the specified shell"),
  Command.withSubcommands([
    completionBashCommand,
    completionFishCommand,
    completionPowershellCommand,
    completionZshCommand,
  ]),
);
