import { Context, Data, Option } from "effect";
import { Command, type HelpDoc } from "effect/cli";
import type { ApiCommandEntry } from "../commands/api/api-command.model.ts";
import { apiCommands } from "../commands/api/generated.ts";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../shared/telemetry/error-actionability.ts";
import { commandPathOf } from "../shared/output/subcommand-help.ts";

/**
 * Per-command `--output`/`-o` enums. The CLI exposes one global `OutputFlag` whose choice set is
 * the union of every command's accepted values (see `command-internal/global-flags.ts`), so each
 * command declares its own accepted subset here. Shell completion and `--help` read it.
 */

/** Accepted `-o`/`--output` values for most resource commands. */
export const RESOURCE_OUTPUT_FORMATS = ["env", "pretty", "json", "toml", "yaml"] as const;

/** Accepted `-o`/`--output` values for `db query`. */
export const QUERY_OUTPUT_FORMATS = ["json", "table", "csv"] as const;

/* Commands whose handlers reject `-o`/`--output` outright and only take `--output-format`. */
const OUTPUT_FLAG_REJECTING_COMMANDS = [
  "config convert",
  "config diff",
  "config pull",
  "config validate",
  "inspect db collation-drift",
  "issues",
  "logs",
  "logs sources",
  "pull",
  "skill display",
  "stack destroy",
  "stack install",
  "stack list",
  "stack logs",
  "stack outdated",
  "stack prune",
  "stack restart",
  "stack start",
  "stack status",
  "stack stop",
  "stack update",
  "whoami",
] as const;

type OutputFlagRejectingCommand = (typeof OUTPUT_FLAG_REJECTING_COMMANDS)[number];

export type InspectDbReportName = OutputFlagRejectingCommand extends infer Path
  ? Path extends `inspect db ${infer Name}`
    ? Name
    : never
  : never;

const commandOutputFormats: Readonly<Record<string, ReadonlyArray<string>>> = {
  "db query": QUERY_OUTPUT_FORMATS,
  ...Object.fromEntries(
    [...OUTPUT_FLAG_REJECTING_COMMANDS, ...apiCommands.map((entry) => entry.command.join(" "))].map(
      (command) => [command, []],
    ),
  ),
};

class OutputFlagRejectedAnnotation extends Context.Service<OutputFlagRejectedAnnotation, true>()(
  "supabase/OutputFlagRejectedAnnotation",
) {}

/* Stack-engine start, status and stop reject -o on paths the legacy commands share. */
export const withOutputFlagRejected = Command.annotate(OutputFlagRejectedAnnotation, true);

/* The `-o`/`--output` values a command accepts; empty when it rejects `-o` outright. */
export const acceptedOutputFormats = (
  path: ReadonlyArray<string>,
  annotations: Context.Context<never>,
): ReadonlyArray<string> =>
  Option.isSome(Context.getOption(annotations, OutputFlagRejectedAnnotation))
    ? []
    : (commandOutputFormats[path.join(" ")] ?? RESOURCE_OUTPUT_FORMATS);

export const withoutRejectedOutputFlag = (doc: HelpDoc.HelpDoc): HelpDoc.HelpDoc =>
  doc.globalFlags !== undefined &&
  acceptedOutputFormats(commandPathOf(doc), doc.annotations).length === 0
    ? { ...doc, globalFlags: doc.globalFlags.filter((flag) => flag.name !== "output") }
    : doc;

/**
 * Raised when `-o`/`--output` carries a value the active command doesn't accept. The message
 * has the form `invalid argument "<value>" for "<flag>" flag: <reason>`.
 */
export class InvalidOutputFormatError extends Data.TaggedError("InvalidOutputFormatError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.invalidInput;
  }
}

/** Formats the accepted-values list for an invalid `-o`/`--output` error. */
export function outputFormatEnumMessage(allowed: ReadonlyArray<string>): string {
  return `must be one of [ ${allowed.join(" | ")} ]`;
}

/**
 * The full rejection message for an invalid `-o` value, in the
 * `invalid argument "<value>" for "<flag>" flag: <reason>` format.
 */
export function invalidOutputFormatMessage(value: string, allowed: ReadonlyArray<string>): string {
  return `invalid argument "${value}" for "-o, --output" flag: ${outputFormatEnumMessage(allowed)}`;
}

/** Directs commands that do not support the legacy output flag to `--output-format`. */
export function unsupportedOutputFlagMessage(
  command: OutputFlagRejectingCommand | ApiCommandEntry,
): string {
  const path = typeof command === "string" ? command : command.command.join(" ");
  return `the -o/--output flag is not supported by ${path}; use --output-format json|stream-json instead.`;
}
