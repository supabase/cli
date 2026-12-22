import { Effect, Option } from "effect";

import { CommandUX } from "../../../command-internal/command-executor.ts";
import { CommandSearch } from "../../../command-search/command-search.service.ts";
import type { SearchOutcome } from "../../../command-search/engine/engine.ts";
import type { HelpSearchFlags } from "./search.command.ts";
import type { ExperimentalFeature } from "../../../shared/config/experimental-feature.ts";
import { resolveSearchAvailability } from "./search.availability.ts";
import type { HelpSearchMatch, HelpSearchResult } from "./search.result.ts";
import {
  PropSearchConfident,
  PropSearchResultCount,
} from "../../../shared/telemetry/event-catalog.ts";
import { recordCommandTelemetry } from "../../../telemetry/command-telemetry-attributes.ts";

const impactRank = { read: 0, write: 1, destructive: 2 } as const;

/**
 * The impact the command declares, raised by a suggested flag whose condition raises it. A
 * suggested flag never lowers it: `command` runs without the flag, and a flag such as `--dry-run`
 * can be suggested because its description shares a word with the task. A group declares none.
 */
const effectOf = (
  { runnable, impact }: SearchOutcome["matches"][number]["entry"],
  suggested: ReadonlySet<string>,
): HelpSearchMatch["effect"] =>
  runnable && impact !== undefined
    ? (impact.when ?? []).reduce<NonNullable<HelpSearchMatch["effect"]>>(
        (effect, condition) =>
          suggested.has(condition.flag) && impactRank[condition.impact] > impactRank[effect]
            ? condition.impact
            : effect,
        impact.default,
      )
    : null;

const toMatch = (
  { entry, flags }: SearchOutcome["matches"][number],
  availability: (feature: ExperimentalFeature | undefined) => HelpSearchMatch["availability"],
): HelpSearchMatch => ({
  path: entry.path,
  command: ["supabase", ...entry.path].join(" "),
  summary: entry.summary,
  runnable: entry.runnable,
  target: entry.runnable ? (entry.target ?? null) : null,
  effect: effectOf(entry, new Set(flags.map(({ flag }) => flag.name))),
  stability: entry.stability,
  availability: availability(entry.gate),
  flags: flags.map(({ flag, value }) => ({
    name: flag.name,
    summary: flag.description ?? "",
    ...(value === undefined ? {} : { value }),
  })),
});

/** Finds the commands that fit the task words; the executor delivers the result in every format. */
export const helpSearch = Effect.fn("help.search")(function* (flags: HelpSearchFlags) {
  const ux = yield* CommandUX;
  const availability = yield* resolveSearchAvailability;
  const outcome = yield* (yield* CommandSearch).search(flags.task.join(" "), {
    limit: flags.limit,
    selection: availability.selection,
  });
  const gates = outcome.matches.flatMap(({ entry }) =>
    entry.gate === undefined ? [] : [entry.gate],
  );
  const describe = yield* availability.describe(gates);
  const output: HelpSearchResult = {
    matches: outcome.matches.map((match) => toMatch(match, describe)),
    confident: outcome.confident,
  };
  yield* Effect.annotateCurrentSpan({
    "search.limit": flags.limit,
    "search.result_count": output.matches.length,
    "search.gated_count": output.matches.filter((match) => !match.availability.enabled).length,
    "search.confident": output.confident,
  });
  // The outcome only: the task words, matched terms and commands never reach telemetry.
  yield* recordCommandTelemetry({
    [PropSearchResultCount]: output.matches.length,
    [PropSearchConfident]: output.confident,
  });
  // A setting that could not be read is worth a warning only when a shown match depends on it.
  const gateFailures = new Set(
    gates.flatMap((gate) => {
      const message = availability.unresolvedGates.get(gate);
      return message === undefined ? [] : [message];
    }),
  );
  for (const message of gateFailures) {
    yield* ux.writeStderrLine(
      `Warning: experimental commands show as not enabled, because ${message}`,
      { suppressInMachineMode: true },
    );
  }
  if (
    Option.isSome(availability.backendUnresolved) &&
    outcome.matches.some(({ entry }) => entry.selection !== "all")
  ) {
    yield* ux.writeStderrLine(
      `Warning: matches show the default backend's commands, because ${availability.backendUnresolved.value}`,
      { suppressInMachineMode: true },
    );
  }
  return { output };
});
