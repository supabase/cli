import { Effect, Option, Schema } from "effect";
import type { Command, Param } from "effect/cli";
import { readExperimentalAccess } from "../../command-internal/command-access-policy.ts";
import { readImpact, type CommandImpact } from "../../command-internal/command-impact.ts";
import { DOCS_SIDEBAR_CATEGORIES, readSidebar } from "../../command-internal/command-sidebar.ts";
import { flagDocumentation } from "../../command-internal/flag-documentation.ts";
import { unwrapParam } from "../../command-internal/param-introspection.ts";
import { STACK_SELECTOR_FLAG_NAMES } from "../../command-internal/stack-target.ts";
import { readApiOperation } from "../../command-internal/api-operation.ts";
import { readSearchHints, type SearchHints } from "../../command-internal/search-hints.ts";
import { readTargetPolicy } from "../../command-internal/target/target-policy.ts";
import { isRemoteFlag } from "../../command-internal/target/target-flags.ts";
import {
  choiceKeysOf,
  commandInternals,
  userGlobalFlagParams,
} from "../../docs/docs-introspection.ts";
import { docsSummary, walkDocsCommands } from "../../docs/docs-spec.ts";
import { renderDescriptionMarkdown } from "../../shared/output/description-markdown.ts";
import { hasOptionalSubcommand } from "../../shared/output/optional-subcommand-usage.ts";
import type { ExperimentalFeature } from "../../shared/config/experimental-feature.ts";
import type {
  SearchEntry,
  SearchFlag,
  SearchGateAdvice,
  SearchSelection,
  SearchSurfaceShard,
} from "./surface.schema.ts";
import { compareText, comparePath } from "./surface-order.ts";

export class SurfaceExtractionError extends Schema.TaggedError<
  SurfaceExtractionError,
  { readonly brand: unique symbol }
>()("SurfaceExtractionError", {
  message: Schema.String,
  problems: Schema.Array(Schema.String),
}) {}

/** A command tree with one opt-in feature turned off, to find the commands that feature adds. */
interface SurfaceGateProbe {
  readonly feature: ExperimentalFeature;
  /** How to turn the feature on, in the wording the opt-in error advice uses. */
  readonly enable: string;
  /** The same tree as its source with only `feature` off. */
  readonly without: Command.Command.Any;
}

/** One backend selection's command tree with every opt-in feature on, and a probe per feature that is on. */
export interface SurfaceRoot {
  readonly selection: Exclude<SearchSelection, "all">;
  readonly root: Command.Command.Any;
  readonly gates: ReadonlyArray<SurfaceGateProbe>;
}

export interface SurfaceInput {
  readonly roots: ReadonlyArray<SurfaceRoot>;
}

const pathKey = (path: ReadonlyArray<string>): string => path.join(" ");

/** Descriptions are markdown; search ranks and shows plain words. */
const plainText = (text: string): string => renderDescriptionMarkdown(text, false).trim();

const hintSet = ({ intents, keywords }: SearchHints): SearchEntry["hints"] => ({
  intents,
  keywords,
});

const impactOf = ({ default: level, when }: CommandImpact): NonNullable<SearchEntry["impact"]> => ({
  default: level,
  ...(when.length === 0 ? {} : { when }),
});

/** Every visible, non-deprecated path of a tree. */
const publishedPaths = (root: Command.Command.Any): ReadonlySet<string> => {
  const paths = new Set<string>();
  walkDocsCommands(root, (_command, path) => paths.add(pathKey(path.slice(1))));
  return paths;
};

/**
 * The command's own flags, then the ones it inherits from parent groups; a local flag wins over an
 * inherited one of the same name, even a hidden one. Hidden and target flags are left out. The
 * root's global flags never appear, because the walk starts below the root and inherits nothing
 * from it.
 */
const flagsOf = (
  command: Command.Command.Any,
  inherited: ReadonlyArray<Param.AnyFlag>,
  where: string,
  problems: Array<string>,
): ReadonlyArray<SearchFlag> => {
  const seen = new Set<string>();
  const flags: Array<SearchFlag> = [];
  const own = commandInternals(command).config.flags.map((param) => ({ param, global: false }));
  const global = [...userGlobalFlagParams(command), ...inherited].map((param) => ({
    param,
    global: true,
  }));
  for (const { param, global: isGlobal } of [...own, ...global]) {
    const unwrapped = unwrapParam(param);
    if (unwrapped === undefined) {
      problems.push(`${where}: a flag wraps an unrecognized Param variant`);
      continue;
    }
    const { single } = unwrapped;
    if (seen.has(single.name)) continue;
    seen.add(single.name);
    if (single.hidden || isRemoteFlag(single)) continue;
    if (isGlobal && STACK_SELECTOR_FLAG_NAMES.some((name) => name === single.name)) continue;
    const choices = flagDocumentation(single).choices ?? choiceKeysOf(single.primitiveType);
    const description = Option.match(single.description, {
      onNone: () => "",
      onSome: plainText,
    });
    const hints = readSearchHints(single.annotations);
    flags.push({
      name: single.name,
      ...(single.aliases.length === 0 ? {} : { aliases: single.aliases.toSorted(compareText) }),
      ...(description === "" ? {} : { description }),
      ...(choices === undefined ? {} : { choices }),
      ...(Option.isNone(hints) ? {} : { hints: hintSet(hints.value) }),
    });
  }
  return flags.toSorted((a, b) => compareText(a.name, b.name));
};

const argumentsOf = (
  command: Command.Command.Any,
  where: string,
  problems: Array<string>,
): NonNullable<SearchEntry["arguments"]> =>
  commandInternals(command).config.arguments.flatMap((param) => {
    const unwrapped = unwrapParam(param);
    if (unwrapped === undefined) {
      problems.push(`${where}: an argument wraps an unrecognized Param variant`);
      return [];
    }
    if (unwrapped.single.hidden) return [];
    const description = Option.match(unwrapped.single.description, {
      onNone: () => "",
      onSome: plainText,
    });
    return [
      {
        name: unwrapped.single.name,
        ...(description === "" ? {} : { description }),
      },
    ];
  });

/** The sidebar category title of a top-level command, which its subcommands inherit. */
const categoryOf = (command: Command.Command.Any): string | undefined => {
  const sidebar = readSidebar(command);
  if (Option.isNone(sidebar) || sidebar.value.category === undefined) return undefined;
  const { category } = sidebar.value;
  return DOCS_SIDEBAR_CATEGORIES.find(({ id }) => id === category)?.title;
};

/** The description without its first line when that line is the summary, which help shows apart. */
const descriptionBody = (command: Command.Command.Any, summary: string): string => {
  const text = command.description ?? "";
  const newline = text.indexOf("\n");
  const body =
    command.shortDescription !== undefined ? text : newline === -1 ? "" : text.slice(newline + 1);
  const plain = plainText(body);
  return plain === summary ? "" : plain;
};

interface SelectionTree {
  readonly entries: ReadonlyArray<SearchEntry>;
  /** Sidebar category title by top-level command. */
  readonly categories: ReadonlyMap<string, string>;
}

/** The entries of one backend selection's tree, each stamped with that selection. */
const entriesOf = (source: SurfaceRoot, problems: Array<string>): SelectionTree => {
  const probes = source.gates.map((gate) => ({ gate, paths: publishedPaths(gate.without) }));
  const entries: Array<SearchEntry> = [];
  const categories = new Map<string, string>();

  walkDocsCommands(source.root, (command, fullPath, inherited, children, publishedChildren) => {
    const path = fullPath.slice(1);
    const key = pathKey(path);
    const where = `${key} (${source.selection})`;
    if (path.length === 1) {
      const category = categoryOf(command);
      if (category !== undefined) categories.set(key, category);
    }

    const runnable = children.length === 0 || hasOptionalSubcommand(command);
    const policy = readTargetPolicy(command);
    if (runnable && Option.isNone(policy)) {
      problems.push(`${where}: runnable command declares no target; add withTargetPolicy`);
    }
    if (Option.isSome(policy) && policy.value.group === "removed") {
      problems.push(`${where}: a removed command is still listed in help`);
    }
    const target =
      runnable && Option.isSome(policy) && policy.value.group !== "removed"
        ? policy.value.group
        : undefined;

    const impact = readImpact(command);
    if (runnable && Option.isNone(impact)) {
      problems.push(`${where}: runnable command declares no impact; add withImpact`);
    }

    const hints = readSearchHints(command.annotations);
    if (Option.isNone(hints)) problems.push(`${where}: no search hints; add withSearchHints`);

    const gating = probes.filter(({ paths }) => !paths.has(key)).map(({ gate }) => gate.feature);
    if (gating.length > 1) {
      problems.push(`${where}: gated by more than one feature (${gating.join(", ")})`);
    }
    const gate = gating[0];

    const summary = plainText(docsSummary(command));
    const description = descriptionBody(command, summary);
    const operationId = Option.getOrUndefined(readApiOperation(command.annotations));
    const flags = runnable ? flagsOf(command, inherited, where, problems) : [];
    const positional = argumentsOf(command, where, problems);

    entries.push({
      path,
      runnable,
      hasSubcommands: publishedChildren.length > 0,
      summary,
      ...(description === "" ? {} : { description }),
      ...(command.examples.length === 0
        ? {}
        : {
            examples: command.examples.map(({ command: text, description: about }) => ({
              command: text,
              ...(about === undefined || plainText(about) === ""
                ? {}
                : { description: plainText(about) }),
            })),
          }),
      ...(positional.length === 0 ? {} : { arguments: positional }),
      ...(flags.length === 0 ? {} : { flags }),
      ...(target === undefined ? {} : { target }),
      ...(runnable && Option.isSome(impact) ? { impact: impactOf(impact.value) } : {}),
      stability:
        gate !== undefined || Option.isSome(readExperimentalAccess(command))
          ? "experimental"
          : "stable",
      ...(gate === undefined ? {} : { gate }),
      // The stack gate is the stack selection itself, so what it adds has no variants to choose between.
      selection: gate === source.selection ? "all" : source.selection,
      ...(operationId === undefined ? {} : { api: { operationId } }),
      hints: Option.isSome(hints) ? hintSet(hints.value) : { intents: [], keywords: [] },
    });
  });

  for (const { gate, paths } of probes) {
    const gated = entries.some((entry) => !paths.has(pathKey(entry.path)));
    if (!gated) {
      problems.push(
        `${source.selection}: turning off ${gate.feature} removes no command, so its gate is not wired to the tree`,
      );
    }
  }
  return { entries, categories };
};

const sameEntry = (a: SearchEntry, b: SearchEntry): boolean =>
  JSON.stringify(a) === JSON.stringify(b);

/**
 * Folds the entries of every backend selection into one list: a path every selection shows
 * identically is stored once as `all`; a path that differs, or exists in only some, keeps one entry
 * per selection.
 */
const mergeSelections = (
  perSource: ReadonlyArray<ReadonlyArray<SearchEntry>>,
): ReadonlyArray<SearchEntry> => {
  const byPath = new Map<string, Array<SearchEntry>>();
  for (const entries of perSource) {
    for (const entry of entries) {
      const key = pathKey(entry.path);
      byPath.set(key, [...(byPath.get(key) ?? []), entry]);
    }
  }
  return [...byPath.values()].flatMap((variants) => {
    const asAll = variants.map((entry): SearchEntry => ({ ...entry, selection: "all" }));
    const [first] = asAll;
    const agree = first !== undefined && asAll.every((entry) => sameEntry(entry, first));
    if (agree && variants.length === perSource.length) return [first];
    // A variant only one backend shows is what the stack backend swaps in or adds, which is experimental.
    return variants.map((entry): SearchEntry =>
      entry.selection === "stack" ? { ...entry, stability: "experimental" } : entry,
    );
  });
};

/** How to enable each gating feature, one text per feature across every selection. */
const gateAdvice = (
  roots: ReadonlyArray<SurfaceRoot>,
  problems: Array<string>,
): ReadonlyMap<string, string> => {
  const advice = new Map<string, string>();
  for (const { feature, enable } of roots.flatMap(({ gates }) => gates)) {
    const known = advice.get(feature);
    if (known !== undefined && known !== enable) {
      problems.push(`${feature}: the selections give different enable advice`);
    }
    advice.set(feature, enable);
  }
  return advice;
};

/**
 * Projects the command trees onto what search ranks and returns, one shard per top-level command.
 * Unlisted and deprecated commands and hidden and target flags are left out. Fails with every
 * problem found when a runnable command declares no target or no impact, or a command has no hints.
 */
export const extractSearchSurface = (
  input: SurfaceInput,
): Effect.Effect<ReadonlyArray<SearchSurfaceShard>, SurfaceExtractionError> =>
  Effect.gen(function* () {
    const problems: Array<string> = [];
    const trees = input.roots.map((source) => entriesOf(source, problems));
    const advice = gateAdvice(input.roots, problems);
    const entries = mergeSelections(trees.map(({ entries: own }) => own));
    const categories = new Map<string, string>();
    for (const [noun, category] of trees.flatMap(({ categories: own }) => [...own])) {
      const known = categories.get(noun);
      if (known !== undefined && known !== category) {
        problems.push(`${noun}: the selections give different sidebar categories`);
      }
      categories.set(noun, category);
    }
    if (problems.length > 0) {
      const unique = [...new Set(problems)].toSorted(compareText);
      return yield* new SurfaceExtractionError({ message: unique.join("\n"), problems: unique });
    }

    const nouns = [...new Set(entries.map(({ path }) => path[0] ?? ""))].toSorted(compareText);
    return nouns.map((noun): SearchSurfaceShard => {
      const own = entries
        .filter(({ path }) => path[0] === noun)
        .toSorted((a, b) => comparePath(a.path, b.path) || compareText(a.selection, b.selection));
      const gates: ReadonlyArray<SearchGateAdvice> = [
        ...new Set(own.flatMap(({ gate }) => (gate === undefined ? [] : [gate]))),
      ]
        .toSorted(compareText)
        .flatMap((feature) => {
          const enable = advice.get(feature);
          return enable === undefined ? [] : [{ feature, enable }];
        });
      const category = categories.get(noun);
      return {
        formatVersion: 1,
        noun,
        ...(category === undefined ? {} : { category }),
        ...(gates.length === 0 ? {} : { gates }),
        entries: own,
      };
    });
  });
