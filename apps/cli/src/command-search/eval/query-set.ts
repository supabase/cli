type QueryKind = "command" | "flag";

/** A task in words and the ids that answer it: a command path, or a command path and a flag. */
interface AnswerableQuery {
  readonly q: string;
  readonly expect: ReadonlyArray<string>;
  readonly kind: QueryKind;
}

/** A task the CLI cannot do: search should not be confident about any match. */
export interface NegativeQuery {
  readonly q: string;
  readonly negative: true;
}

export type EvalQuery = AnswerableQuery | NegativeQuery;

export interface QuerySet {
  readonly id: string;
  readonly queries: ReadonlyArray<EvalQuery>;
}

export const isNegative = (query: EvalQuery): query is NegativeQuery => "negative" in query;

export interface ExpectedId {
  readonly path: string;
  readonly flag: string | undefined;
}

/** `db push` is a command; `db push --dry-run` is a flag of that command. */
export const parseExpectedId = (id: string): ExpectedId => {
  const at = id.indexOf(" --");
  return at < 0 ? { path: id, flag: undefined } : { path: id.slice(0, at), flag: id.slice(at + 3) };
};
