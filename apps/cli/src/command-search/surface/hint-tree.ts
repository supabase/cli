import { Option } from "effect";
import type { Command } from "effect/cli";
import { unwrapParam } from "../../command-internal/param-introspection.ts";
import { rootCommandForFeatures } from "../../cli/root.ts";
import { nouns } from "../../commands/api/api-command-policy.ts";
import { commandInternals } from "../../docs/docs-introspection.ts";
import { docsSummary, walkDocsCommands } from "../../docs/docs-spec.ts";
import { readSearchHints, type SearchHints } from "../../command-internal/search-hints.ts";

export type StackBackend = "legacy" | "stack";

interface HintedFlag {
  readonly name: string;
  readonly hints: Option.Option<SearchHints>;
}

export interface HintedCommand {
  /** Space-joined path below the root, e.g. `db schema declarative sync`. */
  readonly path: string;
  readonly kind: "group" | "command";
  readonly summary: string;
  readonly hints: Option.Option<SearchHints>;
  readonly flags: ReadonlyArray<HintedFlag>;
}

/** Every experimental feature that gates a generated API noun. */
const apiFeatures = [...new Set(Object.values(nouns).map(({ experimental }) => experimental))];

/** The root with every feature on: compute, traces and every API feature. */
export const allFeaturesRoot = (stackBackend: StackBackend): Command.Command.Any =>
  rootCommandForFeatures({ stackBackend, computeEnabled: true, tracesEnabled: true, apiFeatures });

const flagsOf = (command: Command.Command.Any): ReadonlyArray<HintedFlag> =>
  commandInternals(command).config.flags.flatMap((param) => {
    const single = unwrapParam(param)?.single;
    return single === undefined || single.hidden
      ? []
      : [{ name: single.name, hints: readSearchHints(single.annotations) }];
  });

/** The visible commands and groups of a root, with their search hints, in documentation order. */
export const hintedCommands = (root: Command.Command.Any): ReadonlyArray<HintedCommand> => {
  const commands: Array<HintedCommand> = [];
  walkDocsCommands(root, (command, path, _inherited, _children, publishedChildren) => {
    commands.push({
      path: path.slice(1).join(" "),
      kind: publishedChildren.length > 0 ? "group" : "command",
      summary: docsSummary(command),
      hints: readSearchHints(command.annotations),
      flags: flagsOf(command),
    });
  });
  return commands;
};
