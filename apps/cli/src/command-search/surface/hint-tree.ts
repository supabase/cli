import { Option } from "effect";
import type { Command, Param } from "effect/cli";
import { unwrapParam } from "../../command-internal/param-introspection.ts";
import { rootCommandForFeatures } from "../../cli/root.ts";
import { nouns } from "../../commands/api/api-command-policy.ts";
import { commandInternals } from "../../docs/docs-introspection.ts";
import { docsSummary, walkDocsCommands } from "../../docs/docs-spec.ts";
import { hasOptionalSubcommand } from "../../shared/output/optional-subcommand-usage.ts";
import { readSearchHints, type SearchHints } from "../../command-internal/search-hints.ts";

export type StackBackend = "legacy" | "stack";

interface HintedFlag {
  readonly name: string;
  readonly hints: Option.Option<SearchHints>;
}

export interface HintedCommand {
  /** Space-joined path below the root, e.g. `db schema declarative sync`. */
  readonly path: string;
  /** Whether the path has published subcommands. */
  readonly hasSubcommands: boolean;
  /** Whether a user can run the path itself: a leaf, or a group with an optional subcommand like `logs`. */
  readonly runnable: boolean;
  readonly summary: string;
  readonly hints: Option.Option<SearchHints>;
  readonly flags: ReadonlyArray<HintedFlag>;
}

/** Every experimental feature that gates a generated API noun. */
const apiFeatures = [...new Set(Object.values(nouns).map(({ experimental }) => experimental))];

/** The root with every feature on: compute, traces and every API feature. */
export const allFeaturesRoot = (stackBackend: StackBackend): Command.Command.Any =>
  rootCommandForFeatures({ stackBackend, computeEnabled: true, tracesEnabled: true, apiFeatures });

/** The command's own flags, then the ones it inherits from parent groups; a local flag wins over an inherited one of the same name. */
const flagsOf = (
  command: Command.Command.Any,
  inherited: ReadonlyArray<Param.AnyFlag>,
): ReadonlyArray<HintedFlag> => {
  const seen = new Set<string>();
  return [...commandInternals(command).config.flags, ...inherited].flatMap((param) => {
    const single = unwrapParam(param)?.single;
    if (single === undefined || seen.has(single.name)) return [];
    seen.add(single.name);
    if (single.hidden) return [];
    return [{ name: single.name, hints: readSearchHints(single.annotations) }];
  });
};

/** The visible commands and groups of a root, with their search hints, in documentation order. */
export const hintedCommands = (root: Command.Command.Any): ReadonlyArray<HintedCommand> => {
  const commands: Array<HintedCommand> = [];
  walkDocsCommands(root, (command, path, inherited, children, publishedChildren) => {
    commands.push({
      path: path.slice(1).join(" "),
      hasSubcommands: publishedChildren.length > 0,
      runnable: children.length === 0 || hasOptionalSubcommand(command),
      summary: docsSummary(command),
      hints: readSearchHints(command.annotations),
      flags: flagsOf(command, inherited),
    });
  });
  return commands;
};
