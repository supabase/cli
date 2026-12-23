import { Effect, Layer } from "effect";
import { Argument, Command, Flag } from "effect/cli";
import type * as CliCommand from "effect/cli/Command";

import { withImpact } from "../../../command-internal/command-impact.ts";
import { withPermissions } from "../../../command-internal/command-permissions/command-permissions.annotation.ts";
import {
  type ResultReadyContext,
  withManagedHandler,
} from "../../../command-internal/command-executor.ts";
import { withOutputFlagPolicy } from "../../../command-internal/output-flag-policy.ts";
import { unsupportedOutputFlagMessage } from "../../../command-internal/output-formats.ts";
import { withSearchHints } from "../../../command-internal/search-hints.ts";
import { withTargetPolicy } from "../../../command-internal/target/target-policy.ts";
import { commandSearchLayer } from "../../../command-search/command-search.layer.ts";
import { commandRuntimeLayer } from "../../../shared/runtime/command-runtime.layer.ts";
import { telemetryStateLayer } from "../../../telemetry/telemetry-state.layer.ts";
import {
  HELP_SEARCH_MAX_LIMIT,
  HELP_SEARCH_MIN_LIMIT,
  HelpSearchLimitError,
  HelpSearchOutputFlagUnsupportedError,
} from "./search.errors.ts";
import { formatHelpSearch } from "./search.format.ts";
import { helpSearch } from "./search.handler.ts";
import { HelpSearchResult } from "./search.result.ts";

const config = {
  task: Argument.String("task").pipe(
    Argument.withDescription("What you want to do, in your own words."),
    Argument.atLeast(1),
  ),
  limit: Flag.Int("limit").pipe(
    Flag.withDescription(
      `The maximum number of matches to return, ${HELP_SEARCH_MIN_LIMIT}-${HELP_SEARCH_MAX_LIMIT}.`,
    ),
    Flag.withDefault(5),
  ),
} as const;

export type HelpSearchFlags = CliCommand.Command.Config.Infer<typeof config>;

const rejectLimitOutOfRange = ({ limit }: HelpSearchFlags) =>
  limit >= HELP_SEARCH_MIN_LIMIT && limit <= HELP_SEARCH_MAX_LIMIT
    ? Effect.void
    : Effect.fail(
        new HelpSearchLimitError({
          message: `--limit must be between ${HELP_SEARCH_MIN_LIMIT} and ${HELP_SEARCH_MAX_LIMIT}.`,
          suggestion: `Pass a --limit from ${HELP_SEARCH_MIN_LIMIT} to ${HELP_SEARCH_MAX_LIMIT}, or leave it out for 5 matches.`,
        }),
      );

export const helpSearchDeclaration = {
  config,
  output: HelpSearchResult,
  handler: helpSearch,
  hooks: {
    onFlagsParsed: rejectLimitOutOfRange,
    onResultReady: (
      { output }: { readonly output: HelpSearchResult },
      { ux }: ResultReadyContext,
    ) => ux.writeStdout(() => formatHelpSearch(output)),
  },
};

export const helpSearchCommand = Command.make("search", config).pipe(
  withSearchHints({
    intents: [
      "find which command does a task",
      "look up a command by describing what I want",
      "discover the right CLI command without knowing its name",
    ],
    keywords: ["find command", "lookup", "discover", "which command"],
  }),
  Command.withDescription(
    "Find the command for a task described in your own words. Matches list the command, its target, what it changes, and the flags that fit the task. The ranking and result fields are experimental and might change.",
  ),
  Command.withShortDescription("Find the command for a task"),
  Command.withExamples([
    {
      command: "supabase help search reset the local database",
      description: "List the commands that reset the local database",
    },
    {
      command: "supabase help search --limit 2 deploy an edge function --output-format json",
      description: "Return the two best matches as JSON",
    },
  ]),
  withPermissions({ operations: [], noApiEffectFlags: ["limit"] }),
  withManagedHandler({
    ...helpSearchDeclaration,
    runtime: {
      required: commandSearchLayer,
      completion: Layer.mergeAll(telemetryStateLayer, commandRuntimeLayer(["help", "search"])),
    },
  }),
  withOutputFlagPolicy({
    unsupported: () =>
      new HelpSearchOutputFlagUnsupportedError({
        message: unsupportedOutputFlagMessage("help search"),
      }),
  }),
  withTargetPolicy({ group: "local-only", consent: "none" }),
  withImpact("read"),
);
