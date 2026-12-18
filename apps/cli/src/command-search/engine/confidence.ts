import type { SearchIndex } from "./build-index.ts";
import type { CommandHit } from "./rank.ts";
import { GENERIC_SHARE, MIN_COVERAGE, MIN_MARGIN } from "./tuning.ts";
import { stem } from "./text.ts";

/** Exact stem match, or the term is a proper prefix of a word the entry shows (3+ characters). */
const covers = (words: ReadonlySet<string>, term: string): boolean => {
  const stemmed = stem(term);
  if (words.has(stemmed)) return true;
  if (stemmed.length < 3) return false;
  for (const word of words)
    if (word.length > stemmed.length && word.startsWith(stemmed)) return true;
  return false;
};

/** A path and its parent or child paths are one family, whose members do not count against each other. */
const isFamily = (a: string, b: string): boolean =>
  a === b || a.startsWith(`${b} `) || b.startsWith(`${a} `);

/**
 * Share of the query's distinctive terms the top match shows. Terms found in many entries (for
 * example "supabase" or "project") say nothing about which one the user means, so they neither
 * raise nor lower it.
 */
export const coverage = (
  index: SearchIndex,
  top: CommandHit | undefined,
  terms: ReadonlyArray<string>,
): number => {
  if (top === undefined || terms.length === 0) return 0;
  const words = index.coverageTokens[top.entryIndex];
  if (words === undefined) return 0;
  const everyone = index.coverageTokens;
  const distinctive = terms.filter(
    (term) =>
      everyone.filter((other) => covers(other, term)).length / everyone.length <= GENERIC_SHARE,
  );
  if (distinctive.length === 0) return 0;
  return distinctive.filter((term) => covers(words, term)).length / distinctive.length;
};

/** How far the top match leads the next one outside its family, as a share of the top score. */
export const margin = (hits: ReadonlyArray<CommandHit>): number => {
  const [top] = hits;
  if (top === undefined) return 0;
  const next = hits.find((hit) => !isFamily(hit.indexed.key, top.indexed.key));
  return next === undefined ? 1 : (top.score - next.score) / top.score;
};

export const isConfident = (shown: number, lead: number): boolean =>
  shown > MIN_COVERAGE && lead >= MIN_MARGIN;
