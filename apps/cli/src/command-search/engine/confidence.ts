import type { SearchIndex } from "./build-index.ts";
import type { QueryReading } from "./query.ts";
import type { CommandHit } from "./rank.ts";
import { GENERIC_SHARE, MIN_COVERAGE, MIN_MARGIN } from "./tuning.ts";
import { queryTerm, stem, tokenize } from "./text.ts";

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
const coverage = (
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

/**
 * Coverage with each term weighed by how few entries have it, so a word no entry knows weighs most:
 * in "nuke local db" the two words every other command has do not outweigh the one that says what
 * to do. A term also counts as covered when a word it expands to is shown.
 */
const rarityCoverage = (
  index: SearchIndex,
  top: CommandHit | undefined,
  terms: ReadonlyArray<string>,
): number => {
  const words = top === undefined ? undefined : index.coverageTokens[top.entryIndex];
  if (words === undefined) return 0;
  const everyone = index.coverageTokens;
  let total = 0;
  let covered = 0;
  for (const term of terms) {
    const variants = queryTerm(term) ?? [];
    const shows = (tokens: ReadonlySet<string>) =>
      variants.some((variant) => tokens.has(variant)) || covers(tokens, term);
    const count = everyone.filter(shows).length;
    // The inverse document frequency BM25 uses, which stays positive for a word most entries have.
    const weight = Math.log(1 + (everyone.length - count + 0.5) / (count + 0.5));
    total += weight;
    if (shows(words)) covered += weight;
  }
  return total === 0 ? 0 : covered / total;
};

/**
 * How far the top shown match leads the best match outside its family, as a share of the top
 * score. `matches` is every match best first, groups left out of the list included: a group that
 * outscores the top match is a rival even when it is not shown, and the lead is then negative.
 */
export const margin = (top: CommandHit | undefined, matches: ReadonlyArray<CommandHit>): number => {
  if (top === undefined) return 0;
  const next = matches.find((hit) => !isFamily(hit.indexed.key, top.indexed.key));
  return next === undefined ? 1 : (top.score - next.score) / top.score;
};

/** Whether the query rules the top match out: "never delete the branch" and `branches delete`. */
const isRuledOut = (top: CommandHit | undefined, refused: ReadonlyArray<string>): boolean => {
  const path = new Set(tokenize(top?.indexed.key ?? "").map(stem));
  return refused.some((term) => queryTerm(term)?.some((variant) => path.has(variant)));
};

/**
 * Why a match is not confident: `ruled-out` when the query asks not to do it, `coverage` when it
 * shows too few of the words, `margin` when another command is about as good, and `flag` when the
 * query is only flags that several commands or none can take.
 */
export type Weakness = "ruled-out" | "coverage" | "margin" | "flag";

/** What makes the top ranked match weak, if anything. */
export const weaknessOf = (
  index: SearchIndex,
  top: CommandHit | undefined,
  matches: ReadonlyArray<CommandHit>,
  { terms, refused }: Pick<QueryReading, "terms" | "refused">,
): Weakness | undefined => {
  if (isRuledOut(top, refused)) return "ruled-out";
  const covered = Math.min(coverage(index, top, terms), rarityCoverage(index, top, terms));
  if (covered <= MIN_COVERAGE) return "coverage";
  // Written so that a top match with no score of its own, whose lead is not a number, is weak too.
  return margin(top, matches) >= MIN_MARGIN ? undefined : "margin";
};
