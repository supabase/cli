import type { SearchEntry } from "../surface/surface.schema.ts";
import type { SearchIndex } from "./build-index.ts";
import { coverage, isConfident, margin } from "./confidence.ts";
import { admittedCommands, attachFlags, searchFlags, type MatchedFlag } from "./flags.ts";
import { negates, userTerms } from "./query.ts";
import { matchCommands, shownCommands } from "./rank.ts";

interface SearchMatch {
  readonly entry: SearchEntry;
  readonly flags: ReadonlyArray<MatchedFlag>;
}

export interface SearchOutcome {
  readonly matches: ReadonlyArray<SearchMatch>;
  readonly confident: boolean;
  readonly termCount: number;
  readonly flagHitCount: number;
}

export interface SearchOptions {
  readonly limit: number;
}

/** Ranks the entries for a task described in words, each with the flags that fit it. */
export const searchIndex = (
  index: SearchIndex,
  query: string,
  { limit }: SearchOptions,
): SearchOutcome => {
  const terms = userTerms(query, index.vocabulary);
  const flagHits = searchFlags(index, terms);
  const negated = negates(query);
  // A query may name only a flag or one of its values ("dart" is a choice of `gen types --lang`),
  // so the commands those flags belong to are ranked too.
  const matches = matchCommands(index, terms, admittedCommands(index, flagHits, terms));
  const hits = shownCommands(matches);
  const [top] = hits;
  const shown = hits.slice(0, Math.max(0, limit));
  return {
    matches: shown.map((hit) => ({
      entry: hit.indexed.entry,
      flags: attachFlags(
        hit,
        flagHits.filter(({ entryIndex }) => entryIndex === hit.entryIndex),
        terms,
        negated,
      ),
    })),
    confident: shown.length > 0 && isConfident(coverage(index, top, terms), margin(top, matches)),
    termCount: terms.length,
    flagHitCount: flagHits.length,
  };
};
