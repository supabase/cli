import type { ActiveSelection } from "../surface/surface.schema.ts";
import { basicQueries } from "./queries/basic.ts";
import { coverageQueries } from "./queries/coverage.ts";
import { noAnswerQueries } from "./queries/no-answer.ts";
import { paraphraseQueries } from "./queries/paraphrase.ts";
import { safetyQueries } from "./queries/safety.ts";
import type { QuerySet } from "./query-set.ts";
import { scoreSet, type ScoredRun, type SetScore } from "./ranking-check.ts";

export const evalSets: ReadonlyArray<QuerySet> = [
  basicQueries,
  paraphraseQueries,
  coverageQueries,
  safetyQueries,
  noAnswerQueries,
];

/** The most results a user can ask for. */
export const EVAL_LIMIT = 10;

const BACKENDS = ["legacy", "stack"] as const satisfies ReadonlyArray<ActiveSelection>;

interface RankingRecord extends SetScore {
  readonly set: string;
  readonly backend: ActiveSelection;
}

/** Scores every eval set under every backend, with the search the caller builds for each. */
export const recordRanking = (
  searchFor: (backend: ActiveSelection) => (query: string) => ScoredRun,
): ReadonlyArray<RankingRecord> =>
  BACKENDS.flatMap((backend) => {
    const search = searchFor(backend);
    return evalSets.map((set) => ({ set: set.id, backend, ...scoreSet(set, search) }));
  });

const LINE_WIDTH = 100;
const INDENT = "      ";

/** A query's row on one line when it fits, as the formatter writes it, so a regenerated file needs no formatting. */
const renderQuery = (query: SetScore["queries"][number], comma: string): string => {
  const fields = Object.entries(query).map(
    ([name, value]) => `${JSON.stringify(name)}: ${JSON.stringify(value)}`,
  );
  const line = `${INDENT}{ ${fields.join(", ")} }${comma}`;
  if (line.length <= LINE_WIDTH) return line;
  const rows = fields.map((field) => `${INDENT}  ${field}`).join(",\n");
  return `${INDENT}{\n${rows}\n${INDENT}}${comma}`;
};

/** The text of `expected-ranking.json`. */
export const renderRanking = (records: ReadonlyArray<RankingRecord>): string => {
  const rendered = records.map(({ queries, ...counts }) => {
    const head = JSON.stringify(counts, null, 2)
      .split("\n")
      .slice(1, -1)
      .map((line) => `  ${line}`)
      .join("\n");
    const rows = queries.map((query, at) => renderQuery(query, at < queries.length - 1 ? "," : ""));
    return `  {\n${head},\n    "queries": [\n${rows.join("\n")}\n    ]\n  }`;
  });
  return `[\n${rendered.join(",\n")}\n]\n`;
};
