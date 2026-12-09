import { Command } from "effect/cli";
import { computeDeleteCommand } from "./delete/delete.command.ts";
import { computeListCommand } from "./list/list.command.ts";
import { computeLogsCommand } from "./logs/logs.command.ts";
import { computeMigrateFunctionsCommand } from "./migrate-functions/migrate-functions.command.ts";
import { computeNewCommand } from "./new/new.command.ts";
import { computePushCommand } from "./push/push.command.ts";
import { computeStatusCommand } from "./status/status.command.ts";

export const computeCommand = Command.make("compute").pipe(
  Command.withDescription(
    "Manage Supabase Compute (experimental): deploy and run any code. Source code and config are read from `supabase/compute/<name>/`. This command is unstable and may change without notice.",
  ),
  Command.withShortDescription("Manage Supabase Compute (experimental)"),
  Command.withSubcommands([
    computeNewCommand,
    computeMigrateFunctionsCommand,
    computePushCommand,
    computeListCommand,
    computeStatusCommand,
    computeLogsCommand,
    computeDeleteCommand,
  ]),
);
