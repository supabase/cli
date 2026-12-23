type QueryKind = "command" | "flag";

/** A task in words and the ids that answer it: a command path, or a command path and a flag. */
interface AnswerableQuery {
  readonly q: string;
  readonly expect: ReadonlyArray<string>;
  readonly kind: QueryKind;
  /**
   * Flags that do the opposite of what the query asks, as `path --flag` ids: a match that shows one
   * of them under its command does not answer the query.
   */
  readonly reject?: ReadonlyArray<string>;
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
  /** The choice the query asks for, when the id names one. */
  readonly value: string | undefined;
}

/**
 * `db push` is a command; `db push --dry-run` is a flag of that command; `gen types --lang=python`
 * is a flag with the choice the query asks for.
 */
export const parseExpectedId = (id: string): ExpectedId => {
  const at = id.indexOf(" --");
  if (at < 0) return { path: id, flag: undefined, value: undefined };
  const [flag, value] = id.slice(at + 3).split("=");
  return { path: id.slice(0, at), flag, value };
};
