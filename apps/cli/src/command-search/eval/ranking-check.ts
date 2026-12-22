import { isNegative, parseExpectedId, type QuerySet } from "./query-set.ts";

/** What scoring reads of a search match: its path and the flags shown under it. */
interface ScoredMatch {
  readonly entry: { readonly path: ReadonlyArray<string> };
  readonly flags: ReadonlyArray<{
    readonly flag: { readonly name: string };
    readonly value?: string;
  }>;
}

export interface ScoredRun {
  readonly matches: ReadonlyArray<ScoredMatch>;
  readonly confident: boolean;
}

interface SliceScore {
  readonly positives: number;
  readonly top1: number;
  readonly top3: number;
  readonly recall10: number;
  readonly confidentWrong: number;
  readonly mrr: number;
}

/**
 * One query's result. `rank` is the 1-based position of the first match that answers it, or 0 when
 * none of the shown matches does; a query with no answer has no rank.
 */
interface QueryScore {
  readonly q: string;
  readonly rank?: number;
  readonly confident: boolean;
  /** Set when search answers wrongly: the answer is not first, or a query with no answer is confident. */
  readonly miss?: true;
}

export interface SetScore {
  readonly overall: SliceScore;
  readonly command: SliceScore;
  readonly flag: SliceScore;
  readonly negatives: number;
  readonly negativesRejected: number;
  /** Each query's own result, so a move that leaves the counts unchanged still shows. */
  readonly queries: ReadonlyArray<QueryScore>;
}

/** Whether a match is the command an id names, showing the flag and choice the id names, if any. */
const shows = (
  { entry, flags }: ScoredMatch,
  { path, flag, value }: ReturnType<typeof parseExpectedId>,
): boolean =>
  entry.path.join(" ") === path &&
  (flag === undefined ||
    flags.some(
      (shown) => shown.flag.name === flag && (value === undefined || shown.value === value),
    ));

/**
 * The 1-based position of the first match that answers the query, or 0. A flag id is answered
 * only when that flag is shown under its command, with the choice it names when it names one. A
 * match that shows a rejected flag answers nothing.
 */
export const groupedRank = (
  matches: ScoredRun["matches"],
  expect: ReadonlyArray<string>,
  reject: ReadonlyArray<string> = [],
): number => {
  const expected = expect.map(parseExpectedId);
  const rejected = reject.map(parseExpectedId);
  const at = matches.findIndex(
    (match) => expected.some((id) => shows(match, id)) && !rejected.some((id) => shows(match, id)),
  );
  return at + 1;
};

interface Ranked {
  readonly rank: number;
  readonly confident: boolean;
}

const sliceScore = (rows: ReadonlyArray<Ranked>): SliceScore => ({
  positives: rows.length,
  top1: rows.filter(({ rank }) => rank === 1).length,
  top3: rows.filter(({ rank }) => rank >= 1 && rank <= 3).length,
  recall10: rows.filter(({ rank }) => rank >= 1 && rank <= 10).length,
  confidentWrong: rows.filter(({ rank, confident }) => confident && rank !== 1).length,
  mrr:
    rows.length === 0
      ? 0
      : Math.round(
          (rows.reduce((sum, { rank }) => sum + (rank > 0 ? 1 / rank : 0), 0) / rows.length) * 1e4,
        ) / 1e4,
});

/** Counts rather than ratios, so comparing two scores has no float noise; `mrr` is rounded to 4 places. */
export const scoreSet = (set: QuerySet, run: (query: string) => ScoredRun): SetScore => {
  const rows = set.queries.map((query) => ({ query, outcome: run(query.q) }));
  const negatives = rows.filter(({ query }) => isNegative(query));
  const positives = rows.flatMap(({ query, outcome }) =>
    isNegative(query)
      ? []
      : [
          {
            kind: query.kind,
            rank: groupedRank(outcome.matches, query.expect, query.reject),
            confident: outcome.confident,
          },
        ],
  );
  return {
    overall: sliceScore(positives),
    command: sliceScore(positives.filter(({ kind }) => kind === "command")),
    flag: sliceScore(positives.filter(({ kind }) => kind === "flag")),
    negatives: negatives.length,
    negativesRejected: negatives.filter(({ outcome }) => !outcome.confident).length,
    queries: rows.map(({ query, outcome }): QueryScore => {
      const { confident } = outcome;
      if (isNegative(query)) return { q: query.q, confident, ...(confident ? { miss: true } : {}) };
      const rank = groupedRank(outcome.matches, query.expect, query.reject);
      return { q: query.q, rank, confident, ...(rank === 1 ? {} : { miss: true }) };
    }),
  };
};
