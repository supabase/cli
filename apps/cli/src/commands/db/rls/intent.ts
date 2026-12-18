import { Effect, FileSystem, Option, Path, Schema } from "effect";
import { parse } from "smol-toml";
import { operations, type Table, type Operation } from "./catalog.ts";
import { constant, negate, type Predicate } from "./predicate.ts";

export interface Problem {
  code: string;
  message: string;
  path?: string;
  line?: number;
  column?: number;
}
export const problem = (code: string, message: string): Problem => ({ code, message });

const expression = Schema.optionalKey(Schema.NonEmptyString);
const Rule = Schema.Struct({
  table: Schema.NonEmptyString,
  role: Schema.NonEmptyString,
  columns: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  immutable: Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString)),
  select: expression,
  insert: expression,
  update: expression,
  delete: expression,
});
const values = Schema.Record(
  Schema.String,
  Schema.Union([Schema.Boolean, Schema.Literals(["caller", "other", "null"])]),
);
const columns = Schema.optionalKey(Schema.NonEmptyArray(Schema.NonEmptyString));
const Example = Schema.Struct({
  name: Schema.NonEmptyString,
  table: Schema.NonEmptyString,
  role: Schema.NonEmptyString,
  operation: Schema.Literals(operations),
  expect: Schema.Literals(["allow", "deny"]),
  columns,
  read: columns,
  returning: columns,
  row: Schema.optionalKey(values),
  set: Schema.optionalKey(values),
});
export type ExampleInput = typeof Example.Type & { schema: string; path: string; line: number };
const Relationship = Schema.Struct({
  name: Schema.NonEmptyString,
  table: Schema.NonEmptyString,
  key: Schema.NonEmptyString,
  subject: Schema.NonEmptyString,
  active: expression,
  read_only: Schema.optionalKey(Schema.Boolean),
  via: Schema.optionalKey(
    Schema.Struct({
      table: Schema.NonEmptyString,
      id: Schema.NonEmptyString,
      key: Schema.NonEmptyString,
    }),
  ),
});
const Identity = Schema.Struct({
  role: Schema.NonEmptyString,
  function: Schema.NonEmptyString,
  assume: Schema.Literal("null"),
});
const Intent = Schema.Struct({
  identity: Schema.optionalKey(Schema.NonEmptyArray(Identity)),
  relationship: Schema.optionalKey(Schema.NonEmptyArray(Relationship)),
  rule: Schema.optionalKey(Schema.NonEmptyArray(Rule)),
  example: Schema.optionalKey(Schema.NonEmptyArray(Example)),
});
export interface IdentityContract {
  role: string;
  schema: string;
  routine: string;
}
export interface Source {
  path: string;
  line: number;
  predicate: string;
  relationship?: typeof Relationship.Type & { outer: string };
  column?: number;
  columns?: readonly string[];
  immutable?: readonly string[];
}
export interface RuleInput {
  schema: string;
  table: string;
  role: string;
  operation: Operation;
  source: Source;
}

function identifier(token: string) {
  return token.startsWith('"') ? token.slice(1, -1).replaceAll('""', '"') : token.toLowerCase();
}

export const qualifiedName = (text: string) => {
  const parts = /^("(?:[^"]|"")+"|[a-zA-Z_][\w$]*)\.("(?:[^"]|"")+"|[a-zA-Z_][\w$]*)$/.exec(text);
  return parts?.[1] && parts[2]
    ? { schema: identifier(parts[1]), table: identifier(parts[2]) }
    : undefined;
};

export const readIntent = Effect.fn("DbRls.readIntent")(function* (
  workdir: string,
  explicit: Option.Option<string>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const file = Option.getOrElse(explicit, () => "supabase/rls-check.toml");
  const fullPath = Option.isSome(explicit) ? path.resolve(file) : path.join(workdir, file);
  const readError = () => ({
    ...problem("intent_read_error", "Cannot read the intent file."),
    path: file,
  });
  const body = yield* fs
    .readFileString(fullPath)
    .pipe(
      Effect.catch((e) =>
        Option.isNone(explicit) && e.reason._tag === "NotFound"
          ? Effect.undefined
          : Effect.fail(readError()),
      ),
    );
  if (body === undefined) return { file: null, rules: [], examples: [], identities: [] };
  const invalid = (message: string, line?: number) => ({
    ...problem("invalid_intent", message),
    path: file,
    ...(line ? { line } : {}),
  });
  const parsed = yield* Effect.try({
    try: () => parse(body),
    catch: () => invalid("Invalid TOML. Check the syntax and duplicate keys."),
  });
  const doc = yield* Schema.decodeEffect(Intent)(parsed, { onExcessProperty: "error" }).pipe(
    Effect.mapError(() =>
      invalid(
        "Expected [[rule]], [[example]], [[relationship]] or [[identity]]. Check field names and types.",
      ),
    ),
  );
  const relationships = new Map((doc.relationship ?? []).map((r) => [r.name, r]));
  const lines = body.split(/\r?\n/);
  const identityLines = lines.flatMap((l, i) =>
    /^\s*\[\[\s*identity\s*\]\]/.test(l) ? [i + 1] : [],
  );
  const identities: IdentityContract[] = [];
  for (const [index, identity] of (doc.identity ?? []).entries()) {
    const target = identity.function.endsWith("()")
      ? qualifiedName(identity.function.slice(0, -2))
      : undefined;
    if (!target || target.schema !== "public")
      return yield* Effect.fail(
        invalid(
          "Identity functions must use a public schema-qualified name.",
          identityLines[index],
        ),
      );
    if (
      identities.some(
        (item) =>
          item.role === identity.role &&
          item.schema === target.schema &&
          item.routine === target.table,
      )
    )
      return yield* Effect.fail(
        invalid(
          "Identity contracts must be unique for each role and function.",
          identityLines[index],
        ),
      );
    identities.push({ role: identity.role, schema: target.schema, routine: target.table });
  }
  if (relationships.size !== (doc.relationship?.length ?? 0))
    return yield* Effect.fail(invalid("Relationship names must be unique."));
  const rules: RuleInput[] = [];

  const blocks = lines.flatMap((l, i) => (/^\s*\[\[\s*rule\s*\]\]/.test(l) ? [i] : []));
  for (const [index, rule] of (doc.rule ?? []).entries()) {
    const start = blocks[index] ?? 0;
    const name = qualifiedName(rule.table);
    if (!name) return yield* Effect.fail(invalid("Use a schema-qualified table name.", start + 1));
    const selected = operations.filter((k) => rule[k] !== undefined);
    const op = selected[0];
    if (!op || selected.length !== 1)
      return yield* Effect.fail(invalid("Specify exactly one operation per rule.", start + 1));
    if (rule.columns && (op === "delete" || new Set(rule.columns).size !== rule.columns.length))
      return yield* Effect.fail(
        invalid("Columns must be unique and cannot be specified for DELETE.", start + 1),
      );
    if (
      rule.immutable &&
      (op !== "update" || new Set(rule.immutable).size !== rule.immutable.length)
    )
      return yield* Effect.fail(
        invalid("Use immutable with distinct column names on an UPDATE rule.", start + 1),
      );
    const predicate = rule[op] ?? "";
    const line = lines.findIndex(
      (l, i) =>
        i >= start && i < (blocks[index + 1] ?? lines.length) && l.trimStart().startsWith(op),
    );
    if (
      rules.some(
        (r) =>
          r.schema === name.schema &&
          r.table === name.table &&
          r.role === rule.role &&
          r.operation === op,
      )
    )
      return yield* Effect.fail(
        invalid("Duplicate rule for the same table, role, and operation.", start + 1),
      );
    const membership = /^member_of\(\s*([a-zA-Z_][\w$]*)\s*,\s*([a-zA-Z_][\w$]*)\s*\)$/.exec(
      predicate.trim(),
    );
    const relationship = membership?.[2] ? relationships.get(membership[2]) : undefined;
    if (membership && !relationship)
      return yield* Effect.fail(
        invalid("Use member_of(column, relationship) with a declared relationship.", start + 1),
      );
    const offset = lines[line]?.indexOf(predicate) ?? -1;
    rules.push({
      ...name,
      role: rule.role,
      operation: op,
      source: {
        path: file,
        line: line < 0 ? start + 1 : line + 1,
        predicate,
        ...(rule.immutable ? { immutable: rule.immutable } : {}),
        ...(relationship && membership?.[1]
          ? { relationship: { ...relationship, outer: identifier(membership[1]) } }
          : {}),
        ...(offset >= 0 ? { column: offset + 1 } : {}),
        ...(rule.columns ? { columns: rule.columns } : {}),
      },
    });
  }
  for (const name of relationships.keys())
    if (!rules.some((r) => r.source.relationship?.name === name))
      return yield* Effect.fail(invalid("Each relationship must be used by a rule."));
  const examples: ExampleInput[] = [];
  const starts = lines.flatMap((l, i) => (/^\s*\[\[\s*example\s*\]\]/.test(l) ? [i + 1] : []));
  for (const [index, e] of (doc.example ?? []).entries()) {
    const line = starts[index] ?? 1;
    const name = qualifiedName(e.table);
    if (!name || examples.some((x) => x.name === e.name))
      return yield* Effect.fail(
        invalid("Examples require a unique name and schema-qualified table.", line),
      );
    if (
      (e.operation === "delete") === !!e.columns ||
      (e.operation === "select" && e.returning) ||
      (e.read && !["update", "delete"].includes(e.operation)) ||
      (e.set && e.operation !== "update")
    )
      return yield* Effect.fail(
        invalid(
          "Use columns for SELECT, INSERT and UPDATE, set for UPDATE, read for UPDATE or DELETE, and returning for writes.",
          line,
        ),
      );
    examples.push({ ...e, ...name, path: file, line });
  }
  if (!examples.length && !rules.length && !identities.length)
    return yield* Effect.fail(
      invalid("Provide at least one [[rule]], [[example]], or [[identity]]."),
    );
  return { file, rules, examples, identities };
});

// Only parse the intent language. Expressions never enter a source database query.
export const bindIntent = Effect.fnUntraced(function* (
  source: Source,
  table: Table,
  supabase: boolean,
) {
  const error = (message: string, column = 1): Problem => ({
    code: "invalid_expression",
    path: source.path,
    line: source.line,
    column: (source.column ?? 1) + column - 1,
    message,
  });
  if (source.columns?.some((name) => !table.columns.some((c) => c.name === name)))
    return yield* Effect.fail(error("Unknown column in the grant limit."));
  const tokens = Array.from(source.predicate.matchAll(/"(?:[^"]|"")+"|[a-zA-Z_][\w$]*|<>|\S/g));
  if (tokens.length > 128) return yield* Effect.fail(error("The expression exceeds 128 tokens."));
  let pos = 0;
  let issue: Problem | undefined;
  const peek = () => tokens[pos]?.[0].toLowerCase();
  const eat = (s: string) => {
    if (peek() !== s) return false;
    pos++;
    return true;
  };
  const fail = () =>
    error(
      "Expected a Boolean column, identity comparison, or Boolean expression.",
      (tokens[pos]?.index ?? source.predicate.length) + 1,
    );
  function atom(): Predicate | undefined {
    if (eat("(")) {
      const nested = or();
      return eat(")") ? nested : undefined;
    }
    if (eat("true")) return constant(true);
    if (eat("false")) return constant(false);
    const raw = tokens[pos]?.[0];
    if (!raw) return undefined;
    const column = table.columns.find((c) => c.name === identifier(raw));
    if (!column) {
      if (/^[a-z_"]/i.test(raw))
        issue = {
          ...error(
            `Column ${raw} does not exist on ${table.schema}.${table.table}.`,
            (tokens[pos]?.index ?? 0) + 1,
          ),
          code: "unknown_column",
        };
      return undefined;
    }
    pos++;
    if (column.type === 16) return { kind: "boolean", column };
    if ([2950, 19].includes(column.type) && eat("is")) {
      const not = eat("not");
      if (!eat("null")) return undefined;
      const test: Predicate = { kind: "null_column", column };
      return not ? negate(test) : test;
    }
    const ne = eat("<>");
    if (!ne && !eat("=")) return undefined;
    let term: Predicate;
    if (
      column.type === 2950 &&
      supabase &&
      eat("auth") &&
      eat(".") &&
      eat("uid") &&
      eat("(") &&
      eat(")")
    )
      term = { kind: "subject", column };
    else if (column.type === 19 && eat("current_user")) term = { kind: "role", column };
    else return undefined;
    return ne ? negate(term) : term;
  }
  function unary(): Predicate | undefined {
    if (eat("not")) {
      const arg = unary();
      return arg && negate(arg);
    }
    const arg = atom();
    if (!arg || !eat("is")) return arg;
    const not = eat("not");
    const value = eat("true") ? true : eat("false") ? false : eat("null") ? null : undefined;
    if (value === undefined) return undefined;
    const test: Predicate = { kind: "is", arg, value };
    return not ? negate(test) : test;
  }
  function group(kind: "and" | "or", read: () => Predicate | undefined): Predicate | undefined {
    const first = read();
    if (!first) return undefined;
    const terms = [first];
    while (eat(kind)) {
      const next = read();
      if (!next) return undefined;
      terms.push(next);
    }
    return terms.length === 1 ? first : { kind, terms };
  }
  function or() {
    return group("or", () => group("and", unary));
  }
  const result = or();
  if (!result || pos !== tokens.length) return yield* Effect.fail(issue ?? fail());
  return result;
});
