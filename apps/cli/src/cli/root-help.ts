import { Option } from "effect";
import { Command } from "effect/cli";

import { deprecatedShortDescription } from "../command-internal/command-access-policy.ts";
import {
  readTargetPolicy,
  TargetPolicyAnnotation,
} from "../command-internal/target/target-policy.ts";
import { ROOT_GLOBAL_FLAGS } from "../command-internal/global-flags.ts";
import type { CliRootCommand } from "../shared/cli/run.ts";
import { CLI_VERSION, cliBuildChannel } from "../shared/cli/version.ts";

export function rootHelpEntries(root: Command.Command.Any) {
  return root.subcommands
    .flatMap((group) => group.commands)
    .filter((command) => !command.unlisted)
    .map((command) => ({
      name: command.name,
      description: command.description,
      alias: command.alias,
      shortDescription: deprecatedShortDescription(command) ?? command.shortDescription,
      targetPolicy: Option.getOrUndefined(readTargetPolicy(command)),
    }));
}

/** Stable builds carry no label; other builds identify their release channel. */
export function rootDescription(version: string): string {
  switch (cliBuildChannel(version)) {
    case "stable":
      return "Supabase CLI.";
    case "beta":
      return "Supabase CLI (beta channel).";
    case "next":
      return "Supabase CLI (next channel).";
    case "preview":
      return "Supabase CLI (preview build).";
    case "development":
      return "Supabase CLI (development build).";
  }
}

/** The pointer root help gives to finding a command, below the build label. */
const ROOT_HELP_HINT =
  "Find a command with `supabase help search <task words>`; see its details with `supabase <command> --help`.";

/** The root command's description: the build label, then how to find a command. */
export const rootHelpDescription = (version: string): string =>
  `${rootDescription(version)}\n\n${ROOT_HELP_HINT}`;

declare const SUPABASE_CLI_ROOT_HELP: ReturnType<typeof rootHelpEntries> | undefined;

export function builtInRoot(args: ReadonlyArray<string>): CliRootCommand | undefined {
  if (args.length === 1 && args[0] === "--version") {
    return Command.make("supabase").pipe(Command.withGlobalFlags(ROOT_GLOBAL_FLAGS));
  }
  const isRootHelp =
    args.length === 0 || (args.length === 1 && (args[0] === "--help" || args[0] === "-h"));
  if (!isRootHelp || typeof SUPABASE_CLI_ROOT_HELP === "undefined") return undefined;
  return Command.make("supabase").pipe(
    Command.withDescription(rootHelpDescription(CLI_VERSION)),
    Command.withSubcommands(
      SUPABASE_CLI_ROOT_HELP.map((entry) => {
        let command = Command.make(entry.name);
        if (entry.description !== undefined)
          command = command.pipe(Command.withDescription(entry.description));
        if (entry.shortDescription !== undefined)
          command = command.pipe(Command.withShortDescription(entry.shortDescription));
        if (entry.alias !== undefined) command = command.pipe(Command.withAlias(entry.alias));
        if (entry.targetPolicy !== undefined) {
          command = command.pipe(Command.annotate(TargetPolicyAnnotation, entry.targetPolicy));
        }
        return command;
      }),
    ),
    Command.withGlobalFlags(ROOT_GLOBAL_FLAGS),
  );
}
