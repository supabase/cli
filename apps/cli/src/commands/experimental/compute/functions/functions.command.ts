import { Command } from "effect/cli";
import { computeFunctionsDeleteCommand } from "./delete/delete.command.ts";
import { computeFunctionsNewCommand } from "./new/new.command.ts";
import { computeFunctionsPullCommand } from "./pull/pull.command.ts";

export const computeFunctionsCommand = Command.make("functions").pipe(
  Command.withDescription(
    "Move Edge Functions into a compute (experimental): serve functions deployed to the linked project from a compute. This command is unstable and may change without notice.",
  ),
  Command.withShortDescription("Move Edge Functions into a compute (experimental)"),
  Command.withSubcommands([
    computeFunctionsNewCommand,
    computeFunctionsPullCommand,
    computeFunctionsDeleteCommand,
  ]),
);
