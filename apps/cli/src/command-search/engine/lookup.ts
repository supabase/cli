import type { SearchEntry } from "../surface/surface.schema.ts";
import { comparePath } from "../surface/surface-order.ts";
import type { SearchIndex } from "./build-index.ts";
import type { QueryReading } from "./query.ts";
import type { CommandHit } from "./rank.ts";
import { SHARED_FLAG_NAMES } from "./shared-flags.ts";
import { isStopword, stem, tokenize } from "./text.ts";

/** The hit of an entry, or an empty one when no word of the query matched it. */
const hitAt = (
  index: SearchIndex,
  hits: ReadonlyArray<CommandHit>,
  entryIndex: number,
): CommandHit | undefined => {
  const indexed = index.entries[entryIndex];
  return (
    hits.find((hit) => hit.entryIndex === entryIndex) ??
    (indexed === undefined
      ? undefined
      : { entryIndex, indexed, score: 0, match: {}, queryTerms: [] })
  );
};

/** Two parts joined as names, paths and assignments are: `my-app`, `add_users`, `KEY=1`. */
const JOINED_WORD = /[a-z0-9][-_./:=@]+[a-z0-9]/i;

/**
 * Whether a word after a command's path is a value for its argument, not prose: written as one, or
 * a word no command shows. "users" in "migration new users" could be either, so it is not.
 */
const isArgumentValue = ({ coverageTokens }: SearchIndex, word: string): boolean => {
  if (JOINED_WORD.test(word) || /\d/.test(word)) return true;
  const [token] = tokenize(word);
  return (
    token !== undefined &&
    !isStopword(token) &&
    !coverageTokens.some((shown) => shown.has(stem(token)))
  );
};

const wordsKey = (words: ReadonlyArray<string>): string => tokenize(words.join(" ")).join(" ");

/** Whether the words are the command's whole path, alone or with values for its arguments. */
const isTypedAs = (
  index: SearchIndex,
  { path, arguments: args, runnable }: SearchEntry,
  words: ReadonlyArray<string>,
): boolean => {
  if (!runnable) return false;
  const key = wordsKey(path);
  if (wordsKey(words) === key) return true;
  const values = words.slice(path.length);
  return (
    values.length > 0 &&
    values.length <= (args ?? []).length &&
    wordsKey(words.slice(0, path.length)) === key &&
    values.every((word) => isArgumentValue(index, word))
  );
};

/**
 * The runnable command the query types, with or without arguments. Ranking adds up scores over many
 * fields, so a command that repeats a word can outscore the one that word names.
 */
export const typedCommand = (
  index: SearchIndex,
  hits: ReadonlyArray<CommandHit>,
  typedWords: ReadonlyArray<string>,
): CommandHit | undefined =>
  hitAt(
    index,
    hits,
    index.entries.findIndex(({ entry }) => isTypedAs(index, entry, typedWords)),
  );

/** How many of the names are flags of the entry. */
const ownedCount = ({ flags }: SearchEntry, names: ReadonlyArray<string>): number =>
  names.filter((name) => flags?.some((flag) => flag.name === name)).length;

/** The flags a query spells out that say which command it means. */
const tellingFlags = (spelled: ReadonlySet<string>): ReadonlyArray<string> =>
  [...spelled].filter((name) => !SHARED_FLAG_NAMES.has(name));

/**
 * The hits with the commands that have the most of the spelled flags first, each group in its
 * ranked order, and then the commands that have one but matched no word of the query.
 */
export const flagOwnersFirst = (
  index: SearchIndex,
  hits: ReadonlyArray<CommandHit>,
  spelled: ReadonlySet<string>,
): ReadonlyArray<CommandHit> => {
  const names = tellingFlags(spelled);
  if (names.length === 0) return hits;
  const known = new Set(hits.map(({ entryIndex }) => entryIndex));
  const unmatched = index.entries
    .flatMap((indexed, entryIndex): Array<CommandHit> =>
      known.has(entryIndex) || ownedCount(indexed.entry, names) === 0
        ? []
        : [{ entryIndex, indexed, score: 0, match: {}, queryTerms: [] }],
    )
    .toSorted((a, b) => comparePath(a.indexed.entry.path, b.indexed.entry.path));
  return [...hits, ...unmatched].toSorted(
    (a, b) => ownedCount(b.indexed.entry, names) - ownedCount(a.indexed.entry, names),
  );
};

/** Whether the query spells a flag of the entry that says which command it means. */
export const hasSpelledFlag = (entry: SearchEntry, spelled: ReadonlySet<string>): boolean =>
  ownedCount(entry, tellingFlags(spelled)) > 0;

/**
 * How many commands a query that starts with a flag can mean: those with every flag it spells, or
 * none when it spells only shared ones. Undefined when the query starts with words.
 */
export const flagOwnerCount = (
  index: SearchIndex,
  { spelled, typedWords }: QueryReading,
): number | undefined => {
  if (typedWords.length > 0 || spelled.size === 0) return undefined;
  const names = tellingFlags(spelled);
  return names.length === 0
    ? 0
    : index.entries.filter(({ entry }) => ownedCount(entry, names) === names.length).length;
};
