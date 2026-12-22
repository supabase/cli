import type { SearchEntry } from "../surface/surface.schema.ts";
import type { SearchIndex } from "./build-index.ts";
import { coverage, isConfident, isRuledOut, margin, rarityCoverage } from "./confidence.ts";
import { admittedCommands, attachFlags, searchFlags, type MatchedFlag } from "./flags.ts";
import { flagOwnerCount, flagOwnersFirst, typedCommand } from "./lookup.ts";
import { readQuery } from "./query.ts";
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
  const reading = readQuery(query, index.vocabulary);
  const { terms } = reading;
  const flagHits = searchFlags(index, terms);
  // A query may name only a flag or one of its values ("dart" is a choice of `gen types --lang`),
  // so the commands those flags belong to are ranked too.
  const matches = matchCommands(index, terms, admittedCommands(index, flagHits, terms));
  const ranked = flagOwnersFirst(index, shownCommands(matches), reading.spelled);
  const typed = typedCommand(index, ranked, reading.typedPath);
  const hits =
    typed === undefined
      ? ranked
      : [typed, ...ranked.filter(({ entryIndex }) => entryIndex !== typed.entryIndex)];
  const [top] = hits;
  const shown = hits.slice(0, Math.max(0, limit));
  const ownerCount = flagOwnerCount(index, reading);
  const confident =
    typed !== undefined ||
    (ownerCount === undefined
      ? !isRuledOut(top, reading.refused) &&
        isConfident(
          Math.min(coverage(index, top, terms), rarityCoverage(index, top, terms)),
          margin(top, matches),
        )
      : ownerCount === 1);
  return {
    matches: shown.map((hit) => ({
      entry: hit.indexed.entry,
      flags: attachFlags(
        hit,
        flagHits.filter(({ entryIndex }) => entryIndex === hit.entryIndex),
        reading,
      ),
    })),
    confident: shown.length > 0 && confident,
    termCount: terms.length,
    flagHitCount: flagHits.length,
  };
};
