/**
 * Pure helpers for `db lint` output.
 *
 * The shapes' JSON key names and declaration order are an established output
 * contract, so the encoder reproduces the pretty-printed output byte-for-byte.
 * `omitempty` fields are modelled as optional and simply omitted when empty;
 * `level` / `message` have no `omitempty` and are always present.
 */

import { Option, Predicate, Schema } from "effect";

import { encodeHtmlSafeJsonIndented } from "../../../command-internal/html-safe-json.ts";
import { makeLevelEnum } from "../../../command-internal/fail-on.ts";

/** Lowest severity first. */
export const LINT_ALLOWED_LEVELS = ["warning", "error"] as const;

/** Prefix match over the allowed levels. */
export const LINT_LEVEL_ENUM = makeLevelEnum(LINT_ALLOWED_LEVELS, "prefix");

const LintStatementSchema = Schema.Struct({ lineNumber: Schema.String, text: Schema.String });
const LintQuerySchema = Schema.Struct({ position: Schema.String, text: Schema.String });

/** A single lint issue, with fields in the established output-contract order. */
const LintIssueSchema = Schema.Struct({
  level: Schema.String,
  message: Schema.String,
  statement: Schema.optionalKey(LintStatementSchema),
  query: Schema.optionalKey(LintQuerySchema),
  hint: Schema.optionalKey(Schema.String),
  detail: Schema.optionalKey(Schema.String),
  context: Schema.optionalKey(Schema.String),
  sqlState: Schema.optionalKey(Schema.String),
});

export const LintResultSchema = Schema.Struct({
  function: Schema.String,
  issues: Schema.Array(LintIssueSchema),
});
type LintStatement = typeof LintStatementSchema.Type;
type LintQuery = typeof LintQuerySchema.Type;
type LintIssue = typeof LintIssueSchema.Type;
export type LintResult = typeof LintResultSchema.Type;

/**
 * Decodes a JSON value into a plain string field of the issue/statement/query
 * shapes: absent or `null` is the zero value `""`; a present non-string
 * (number/bool/object/array) throws (the handler maps it to
 * `DbLintMalformedJsonError`).
 */
function requireLintString(value: unknown, field: string): string {
  if (value === undefined || value === null) return "";
  if (typeof value !== "string") {
    throw new TypeError(`invalid lint ${field}: expected a string`);
  }
  return value;
}

function normalizeStatement(value: unknown): LintStatement | undefined {
  // absent/null → omitted; present non-object (string/number/array) → throw.
  if (value === undefined || value === null) return undefined;
  if (!Predicate.isObject(value)) {
    throw new TypeError("invalid lint statement: expected an object");
  }
  return {
    lineNumber: requireLintString(value["lineNumber"], "statement.lineNumber"),
    text: requireLintString(value["text"], "statement.text"),
  };
}

function normalizeQuery(value: unknown): LintQuery | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Predicate.isObject(value)) {
    throw new TypeError("invalid lint query: expected an object");
  }
  return {
    position: requireLintString(value["position"], "query.position"),
    text: requireLintString(value["text"], "query.text"),
  };
}

/** Builds an `Issue` in the established output-contract order, dropping empty `omitempty` fields. */
function normalizeIssue(value: unknown): LintIssue {
  const record: { readonly [key: string]: unknown } = Predicate.isObject(value) ? value : {};
  const issue: {
    level: string;
    message: string;
    statement?: LintStatement;
    query?: LintQuery;
    hint?: string;
    detail?: string;
    context?: string;
    sqlState?: string;
  } = {
    level: requireLintString(record["level"], "level"),
    message: requireLintString(record["message"], "message"),
  };

  const statement = normalizeStatement(record["statement"]);
  if (statement !== undefined) issue.statement = statement;
  const query = normalizeQuery(record["query"]);
  if (query !== undefined) issue.query = query;
  const hint = requireLintString(record["hint"], "hint");
  if (hint !== "") issue.hint = hint;
  const detail = requireLintString(record["detail"], "detail");
  if (detail !== "") issue.detail = detail;
  const context = requireLintString(record["context"], "context");
  if (context !== "") issue.context = context;
  const sqlState = requireLintString(record["sqlState"], "sqlState");
  if (sqlState !== "") issue.sqlState = sqlState;

  return issue;
}

/**
 * Parses the `plpgsql_check_function(... format:='json')` payload for one function and
 * overrides `function` with `<schema>.<proname>`. Throws on malformed JSON (mapped to
 * `DbLintMalformedJsonError` by the handler): a top-level `null` decodes to the zero
 * value, but any other non-object, a present-but-not-array `issues`, or a non-object
 * issue entry throws instead of being silently coerced to an empty ("no lint errors")
 * result.
 */
export function parseLintResult(jsonText: string, functionName: string): LintResult {
  const parsed: unknown = JSON.parse(jsonText);
  if (parsed === null) {
    return { function: functionName, issues: [] };
  }
  if (!Predicate.isObject(parsed)) {
    throw new TypeError("invalid lint result: expected an object");
  }
  const issuesField = parsed["issues"];
  let issuesRaw: ReadonlyArray<unknown>;
  if (issuesField === undefined || issuesField === null) {
    issuesRaw = [];
  } else if (Array.isArray(issuesField)) {
    issuesRaw = issuesField;
  } else {
    throw new TypeError("invalid lint issues: expected an array");
  }
  // A null entry decodes to a zero-value issue (handled by `normalizeIssue`'s
  // fallback), not skipped.
  for (const entry of issuesRaw) {
    if (entry !== null && !Predicate.isObject(entry)) {
      throw new TypeError("invalid lint issue: expected an object");
    }
  }
  // Validates `function`'s type (throwing if non-string) before discarding it for
  // the override below.
  requireLintString(parsed["function"], "function");
  return { function: functionName, issues: issuesRaw.map(normalizeIssue) };
}

/** One `--ignore` rule; `text` is a literal, case-sensitive part of the message ("" matches any). */
export interface LintIgnoreRule {
  readonly sqlState: string;
  readonly text: string;
}

/** Parses one `--ignore <sqlstate>[:<text>]` value, splitting at the first colon. */
export function parseLintIgnoreRule(raw: string): Option.Option<LintIgnoreRule> {
  const separator = raw.indexOf(":");
  const sqlState = separator === -1 ? raw : raw.slice(0, separator);
  const text = separator === -1 ? "" : raw.slice(separator + 1);
  if (!/^[0-9A-Za-z]{5}$/u.test(sqlState) || (separator !== -1 && text === "")) {
    return Option.none();
  }
  return Option.some({ sqlState: sqlState.toUpperCase(), text });
}

/** Drops ignored issues, issues below `minLevel`, and results left without any issue. */
export function filterLintResult(
  results: ReadonlyArray<LintResult>,
  minLevel: number,
  ignore: ReadonlyArray<LintIgnoreRule>,
): ReadonlyArray<LintResult> {
  const filtered: Array<LintResult> = [];
  for (const result of results) {
    const issues = result.issues.filter(
      (issue) =>
        LINT_LEVEL_ENUM.toEnum(issue.level) >= minLevel &&
        !ignore.some(
          (rule) => issue.sqlState === rule.sqlState && issue.message.includes(rule.text),
        ),
    );
    if (issues.length > 0) filtered.push({ function: result.function, issues });
  }
  return filtered;
}

/**
 * Encodes the filtered results as the established output contract: pretty
 * 2-space JSON array, struct-order keys, trailing newline. An empty slice
 * produces no output, so the caller skips emission instead.
 *
 * `normalizeIssue` / `parseLintResult` already build their objects in
 * the established order with `omitempty` fields dropped, so the values feed
 * straight to the order-preserving encoder.
 */
export function encodeLintResults(results: ReadonlyArray<LintResult>): string {
  return encodeHtmlSafeJsonIndented(results);
}
