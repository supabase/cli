import MiniSearch, { type SearchOptions } from "minisearch";
import type {
  ActiveSelection,
  SearchEntry,
  SearchFlag,
  SearchHintSet,
  SearchSurfaceShard,
} from "../surface/surface.schema.ts";
import {
  COMMAND_BOOST,
  FLAG_BOOST,
  FUZZY_DISTANCE,
  FUZZY_MIN_LENGTH,
  GROUP_BOOST,
  OPERATION_ID_BOOST,
  PREFIX_MIN_LENGTH,
} from "./tuning.ts";
import { indexTerm, queryTerm, splitName, stem, isStopword, tokenize } from "./text.ts";

export interface IndexedEntry {
  readonly entry: SearchEntry;
  /** The path joined with spaces. */
  readonly key: string;
  readonly kind: "group" | "command";
  readonly category: string | undefined;
}

interface IndexedFlag {
  readonly entryIndex: number;
  readonly flag: SearchFlag;
}

interface CommandDocument {
  readonly id: number;
  readonly pathText: string;
  readonly intents: string;
  readonly shortDescription: string;
  readonly description: string;
  readonly examples: string;
  readonly argumentText: string;
  readonly flagNames: string;
  readonly category: string;
  readonly operationId: string;
}

interface FlagDocument {
  readonly id: number;
  readonly flagText: string;
  readonly flagChoices: string;
  readonly intents: string;
  readonly description: string;
}

export interface SearchIndex {
  readonly commands: MiniSearch<CommandDocument>;
  readonly flags: MiniSearch<FlagDocument>;
  readonly entries: ReadonlyArray<IndexedEntry>;
  readonly flagEntries: ReadonlyArray<IndexedFlag>;
  /** Stems of the words in command paths and flag names, which a query may join into one word. */
  readonly vocabulary: ReadonlySet<string>;
  /** Per entry, the stems of every word the entry shows. */
  readonly coverageTokens: ReadonlyArray<ReadonlySet<string>>;
}

const COMMAND_FIELDS = [
  "pathText",
  "intents",
  "shortDescription",
  "description",
  "examples",
  "argumentText",
  "flagNames",
  "category",
  "operationId",
] as const;

const FLAG_FIELDS = ["flagText", "flagChoices", "intents", "description"] as const;

/** MiniSearch types a document id as `any`; ids here are positions in the entry or flag lists. */
export const itemAt = <T>(items: ReadonlyArray<T>, id: unknown): T | undefined =>
  typeof id === "number" ? items[id] : undefined;

const hintText = (hints: SearchHintSet | undefined): string =>
  hints === undefined ? "" : [...hints.intents, ...hints.keywords].join(" ");

const exampleText = (entry: SearchEntry): ReadonlyArray<string> =>
  (entry.examples ?? []).map(({ command, description }) => `${command} ${description ?? ""}`);

const argumentTexts = (entry: SearchEntry): ReadonlyArray<string> =>
  (entry.arguments ?? []).map(({ name, description }) => `${splitName(name)} ${description ?? ""}`);

const commandDocument = (id: number, { entry, key, category }: IndexedEntry): CommandDocument => ({
  id,
  pathText: key,
  intents: hintText(entry.hints),
  shortDescription: entry.summary,
  description: entry.description ?? "",
  examples: exampleText(entry).join(" "),
  argumentText: argumentTexts(entry).join(" "),
  flagNames: (entry.flags ?? []).map(({ name }) => splitName(name)).join(" "),
  category: category ?? "",
  operationId: entry.api?.operationId ?? "",
});

const flagDocument = (id: number, { flag }: IndexedFlag): FlagDocument => ({
  id,
  flagText: [splitName(flag.name), ...(flag.aliases ?? [])].join(" "),
  flagChoices: (flag.choices ?? []).join(" "),
  intents: hintText(flag.hints),
  description: flag.description ?? "",
});

const coverageText = ({ entry, key }: IndexedEntry): string =>
  [
    key,
    entry.summary,
    entry.description,
    hintText(entry.hints),
    ...exampleText(entry),
    ...(entry.arguments ?? []).map(({ name, description }) => `${name} ${description ?? ""}`),
    ...(entry.flags ?? []).map(
      ({ name, aliases, choices, description, hints }) =>
        `${name} ${(aliases ?? []).join(" ")} ${(choices ?? []).join(" ")} ${description ?? ""} ${hintText(hints)}`,
    ),
  ].join(" ");

const sharedOptions = {
  fuzzy: (term) => (term.length >= FUZZY_MIN_LENGTH ? FUZZY_DISTANCE : false),
  prefix: (term) => term.length >= PREFIX_MIN_LENGTH,
  combineWith: "OR",
  processTerm: queryTerm,
} satisfies SearchOptions;

/**
 * Whether the active backend's command tree has the entry. A match must agree with the `--help`
 * that follows it, so entries of the other backend are left out, and so are the entries the stack
 * gate adds: turning that gate on is what selects the stack backend, so legacy never has them.
 */
const shownIn = (entry: SearchEntry, selection: ActiveSelection): boolean =>
  entry.gate === "stack"
    ? selection === "stack"
    : entry.selection === "all" || entry.selection === selection;

/** The entries of one backend's `--help`, then everything the index knows is computed from them alone. */
export const buildSearchIndex = (
  shards: ReadonlyArray<SearchSurfaceShard>,
  selection: ActiveSelection,
): SearchIndex => {
  const entries = shards.flatMap(({ entries: own, category }): ReadonlyArray<IndexedEntry> =>
    own
      .filter((entry) => shownIn(entry, selection))
      .map((entry) => ({
        entry,
        key: entry.path.join(" "),
        kind: entry.hasSubcommands ? "group" : "command",
        category,
      })),
  );
  const flagEntries = entries.flatMap(({ entry }, entryIndex) =>
    (entry.flags ?? []).map((flag): IndexedFlag => ({ entryIndex, flag })),
  );

  const commands = new MiniSearch<CommandDocument>({
    fields: [...COMMAND_FIELDS],
    processTerm: indexTerm,
    searchOptions: {
      boost: { ...COMMAND_BOOST, operationId: OPERATION_ID_BOOST },
      ...sharedOptions,
      boostDocument: (id) => (itemAt(entries, id)?.kind === "group" ? GROUP_BOOST : 1),
    },
  });
  commands.addAll(entries.map((indexed, id) => commandDocument(id, indexed)));

  const flags = new MiniSearch<FlagDocument>({
    fields: [...FLAG_FIELDS],
    processTerm: indexTerm,
    searchOptions: { boost: { ...FLAG_BOOST }, ...sharedOptions },
  });
  flags.addAll(flagEntries.map((indexed, id) => flagDocument(id, indexed)));

  const vocabulary = new Set<string>();
  for (const { key } of entries) for (const token of tokenize(key)) vocabulary.add(stem(token));
  for (const { flag } of flagEntries) {
    for (const token of tokenize(flag.name)) vocabulary.add(stem(token));
  }

  const coverageTokens = entries.map(
    (indexed) =>
      new Set(
        tokenize(coverageText(indexed))
          .filter((token) => token.length >= 2 && !isStopword(token))
          .map(stem),
      ),
  );

  return { commands, flags, entries, flagEntries, vocabulary, coverageTokens };
};
