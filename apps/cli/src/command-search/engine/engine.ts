import type { SearchEntry } from "../surface/surface.schema.ts";
import type { SearchIndex } from "./build-index.ts";
import { weaknessOf, type Weakness } from "./confidence.ts";
import { admittedCommands, attachFlags, searchFlags, type MatchedFlag } from "./flags.ts";
import { flagOwnerCount, flagOwnersFirst, hasSpelledFlag, typedCommand } from "./lookup.ts";
import { readQuery, type QueryReading } from "./query.ts";
import { matchCommands, shownCommands, type CommandHit } from "./rank.ts";
import { queryTerm } from "./text.ts";

interface SearchMatch {
  readonly entry: SearchEntry;
  readonly flags: ReadonlyArray<MatchedFlag>;
}

export interface SearchOutcome {
  readonly matches: ReadonlyArray<SearchMatch>;
  readonly confident: boolean;
  /** How the first match was found: the query types its path, spells its flag, or it ranked first. */
  readonly matchKind: "command" | "flag" | "ranked" | undefined;
  /** Why the first match is not confident. */
  readonly weakness: Weakness | undefined;
  readonly termCount: number;
  /** The words of the query that nothing matched, not even as a typo. */
  readonly unmatchedTermCount: number;
  readonly flagHitCount: number;
}

export interface SearchOptions {
  readonly limit: number;
}

/** How the first match was found and how far to trust it. */
const judge = (
  index: SearchIndex,
  first: CommandHit | undefined,
  isTyped: boolean,
  matches: ReadonlyArray<CommandHit>,
  reading: QueryReading,
): Pick<SearchOutcome, "confident" | "matchKind" | "weakness"> => {
  if (first === undefined) return { confident: false, matchKind: undefined, weakness: undefined };
  if (isTyped) return { confident: true, matchKind: "command", weakness: undefined };
  const ownerCount = flagOwnerCount(index, reading);
  const ambiguous = ownerCount === 1 ? undefined : "flag";
  const weakness =
    ownerCount === undefined ? weaknessOf(index, first, matches, reading) : ambiguous;
  return {
    confident: weakness === undefined,
    matchKind: hasSpelledFlag(first.indexed.entry, reading.spelled) ? "flag" : "ranked",
    weakness,
  };
};

/** Ranks the entries for a task described in words, each with the flags that fit it. */
export const searchIndex = (
  index: SearchIndex,
  query: string,
  { limit }: SearchOptions,
): SearchOutcome => {
  const reading = readQuery(query, index.vocabulary);
  const { terms, spelled } = reading;
  const flagHits = searchFlags(index, terms);
  // A query may name only a flag or one of its values ("dart" is a choice of `gen types --lang`),
  // so the commands those flags belong to are ranked too.
  const matches = matchCommands(index, terms, admittedCommands(index, flagHits, terms));
  const ranked = flagOwnersFirst(index, shownCommands(matches), spelled);
  const typed = typedCommand(index, ranked, reading.typedPath);
  const hits =
    typed === undefined
      ? ranked
      : [typed, ...ranked.filter(({ entryIndex }) => entryIndex !== typed.entryIndex)];
  const shown = hits.slice(0, Math.max(0, limit));
  const found = new Set([...matches, ...flagHits].flatMap(({ queryTerms }) => queryTerms));
  return {
    matches: shown.map((hit) => ({
      entry: hit.indexed.entry,
      flags: attachFlags(
        hit,
        flagHits.filter(({ entryIndex }) => entryIndex === hit.entryIndex),
        reading,
      ),
    })),
    ...judge(index, shown[0], typed !== undefined, matches, reading),
    termCount: terms.length,
    unmatchedTermCount: terms.filter(
      (term) => !queryTerm(term)?.some((variant) => found.has(variant)),
    ).length,
    flagHitCount: flagHits.length,
  };
};
