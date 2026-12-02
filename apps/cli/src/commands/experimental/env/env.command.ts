import { Command } from "effect/cli";
import { envSetCommand } from "./set/set.command.ts";

export const envCommand = Command.make("env").pipe(
  Command.withDescription(
    "Manage the secrets and variables of a project's environments (experimental). Branches receive the values of their environment when they deploy. This command is unstable and may change without notice.",
  ),
  Command.withShortDescription("Manage environment secrets and variables (experimental)"),
  Command.withSubcommands([envSetCommand]),
);
