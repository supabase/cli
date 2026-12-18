import type { SearchEntry } from "../surface/surface.schema.ts";
import type { SearchIndex } from "./build-index.ts";
import { coverage, isConfident, margin } from "./confidence.ts";
import { attachFlags, searchFlags, type MatchedFlag } from "./flags.ts";
import { boundQuery, userTerms } from "./query.ts";
import { rankCommands } from "./rank.ts";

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
  const read = boundQuery(query);
  const terms = userTerms(read, index.vocabulary);
  const hits = rankCommands(index, terms);
  const flagHits = searchFlags(index, terms);
  const [top] = hits;
  return {
    matches: hits.slice(0, limit).map((hit) => ({
      entry: hit.indexed.entry,
      flags: attachFlags(
        hit,
        flagHits.filter(({ entryIndex }) => entryIndex === hit.entryIndex),
        terms,
        read,
      ),
    })),
    confident: isConfident(coverage(index, top, terms), margin(hits)),
    termCount: terms.length,
    flagHitCount: flagHits.length,
  };
};
