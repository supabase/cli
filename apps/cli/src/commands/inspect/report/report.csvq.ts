import { Data, Option } from "effect";
import {
  actionability,
  type CliErrorActionabilityDeclaration,
  ErrorActionabilityId,
} from "../../../shared/telemetry/error-actionability.ts";

/**
 * A hand-written evaluator for the csvq SQL subset (`github.com/mithrandie/csvq`) that `inspect
 * report` rule queries use — no JS port exists, and neither DuckDB nor alasql speaks csvq's
 * dialect. Every CSV cell is a string, so only computed values (an aggregate over zero rows, or
 * arithmetic on a non-numeric operand) can be NULL. A comparison is numeric only when both sides
 * parse under strict rules — no whitespace or digit grouping, so `" 2,000"` compares as a string.
 */

/**
 * Thrown for grammar or evaluation outside the supported csvq subset; the rule evaluator
 * surfaces it as the rule's STATUS cell instead of failing the command.
 */
export class InspectCsvqError extends Data.TaggedError("InspectCsvqError")<{
  readonly message: string;
}> {
  get [ErrorActionabilityId](): CliErrorActionabilityDeclaration {
    return actionability.impossibleState;
  }
}

// RFC 4180 CSV, the shape Postgres `COPY ... WITH CSV HEADER` emits. Every field is a string;
// quoting only affects escaping, not value identity.

/** A parsed CSV table: header → column index, plus the data rows as strings. */
export interface CsvTable {
  readonly columns: ReadonlyMap<string, number>;
  readonly rows: ReadonlyArray<ReadonlyArray<string>>;
}

function parseCsvRecords(text: string): Array<Array<string>> {
  const records: Array<Array<string>> = [];
  let field = "";
  let row: Array<string> = [];
  let inQuotes = false;
  let started = false;
  const pushField = () => {
    row.push(field);
    field = "";
  };
  const pushRow = () => {
    pushField();
    records.push(row);
    row = [];
    started = false;
  };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (inQuotes) {
      started = true;
      if (ch === '"') {
        if (text[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"') {
      inQuotes = true;
      started = true;
    } else if (ch === ",") {
      pushField();
      started = true;
    } else if (ch === "\n") {
      // `pushRow` resets `started`, so a trailing `\n` leaves no phantom row.
      pushRow();
    } else if (ch === "\r") {
      // Swallows a bare or `\r\n` CR outside quotes without marking the record started, so a
      // trailing CR can't synthesize an empty record at EOF.
    } else {
      field += ch;
      started = true;
    }
  }
  // Flush a trailing record unless the input ended exactly on a row boundary.
  if (started || field.length > 0 || row.length > 0) {
    pushRow();
  }
  return records;
}

/** Parse CSV bytes/text into a header-indexed table. */
export function parseReportCsv(input: Uint8Array | string): CsvTable {
  const text = typeof input === "string" ? input : new TextDecoder().decode(input);
  const records = parseCsvRecords(text);
  const header = records[0];
  if (header === undefined) {
    return { columns: new Map(), rows: [] };
  }
  const columns = new Map<string, number>();
  header.forEach((name, index) => {
    columns.set(name.toLowerCase(), index);
  });
  return { columns, rows: records.slice(1) };
}

type Token =
  | { readonly t: "ident"; readonly v: string }
  | { readonly t: "btick"; readonly v: string }
  | { readonly t: "str"; readonly v: string }
  | { readonly t: "num"; readonly v: number }
  | { readonly t: "op"; readonly v: string }
  | { readonly t: "punct"; readonly v: string }
  | { readonly t: "eof" };

const IDENT_START = /[A-Za-z_]/;
const IDENT_PART = /[A-Za-z0-9_]/;

function tokenize(sql: string): Array<Token> {
  const tokens: Array<Token> = [];
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i++;
      continue;
    }
    if (ch === "'") {
      let value = "";
      i++;
      while (i < sql.length) {
        if (sql[i] === "'") {
          if (sql[i + 1] === "'") {
            value += "'";
            i += 2;
          } else {
            i++;
            break;
          }
        } else {
          value += sql[i];
          i++;
        }
      }
      tokens.push({ t: "str", v: value });
      continue;
    }
    if (ch === "`") {
      let value = "";
      i++;
      while (i < sql.length && sql[i] !== "`") {
        value += sql[i];
        i++;
      }
      i++;
      tokens.push({ t: "btick", v: value });
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "." && /[0-9]/.test(sql[i + 1] ?? ""))) {
      let raw = "";
      while (i < sql.length && /[0-9.eE+-]/.test(sql[i] ?? "")) {
        // Stop a sign that is not part of an exponent (e.g. `1-2`).
        if ((sql[i] === "+" || sql[i] === "-") && !/[eE]/.test(sql[i - 1] ?? "")) break;
        raw += sql[i];
        i++;
      }
      const n = Number(raw);
      if (!Number.isFinite(n))
        throw new InspectCsvqError({ message: `invalid number literal: ${raw}` });
      tokens.push({ t: "num", v: n });
      continue;
    }
    if (IDENT_START.test(ch)) {
      let value = "";
      while (i < sql.length && IDENT_PART.test(sql[i] ?? "")) {
        value += sql[i];
        i++;
      }
      tokens.push({ t: "ident", v: value });
      continue;
    }
    // Multi-char operators first.
    const two = sql.slice(i, i + 2);
    if (two === "<=" || two === ">=" || two === "<>" || two === "!=") {
      tokens.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (two === "||") {
      tokens.push({ t: "op", v: two });
      i += 2;
      continue;
    }
    if (
      ch === "=" ||
      ch === "<" ||
      ch === ">" ||
      ch === "*" ||
      ch === "/" ||
      ch === "+" ||
      ch === "-"
    ) {
      tokens.push({ t: "op", v: ch });
      i++;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "," || ch === "." || ch === ";") {
      tokens.push({ t: "punct", v: ch });
      i++;
      continue;
    }
    throw new InspectCsvqError({ message: `unexpected character: ${ch}` });
  }
  tokens.push({ t: "eof" });
  return tokens;
}

type ValNode =
  | { readonly k: "num"; readonly n: number }
  | { readonly k: "str"; readonly s: string }
  | { readonly k: "col"; readonly name: string }
  | { readonly k: "binop"; readonly op: string; readonly l: ValNode; readonly r: ValNode }
  | { readonly k: "float"; readonly e: ValNode }
  | {
      readonly k: "replace";
      readonly e: ValNode;
      readonly search: string;
      readonly replacement: string;
    };

type CondNode =
  | { readonly k: "or"; readonly l: CondNode; readonly r: CondNode }
  | { readonly k: "and"; readonly l: CondNode; readonly r: CondNode }
  | { readonly k: "not"; readonly e: CondNode }
  | { readonly k: "cmp"; readonly op: string; readonly l: ValNode; readonly r: ValNode }
  | { readonly k: "isnull"; readonly e: ValNode; readonly negated: boolean };

type AggFn = "LISTAGG" | "COUNT" | "SUM" | "MIN" | "MAX" | "AVG";

type AggNode =
  | { readonly fn: "COUNT"; readonly star: true }
  | {
      readonly fn: AggFn;
      readonly star?: undefined;
      readonly col: string;
      readonly sep?: string; // LISTAGG separator
    };

type SelectExpr =
  | { readonly agg: AggNode; readonly expr?: undefined }
  | { readonly agg?: undefined; readonly expr: ValNode }; // plain (non-aggregate) scalar expression

type SelectStmt = SelectExpr & {
  readonly table: string;
  readonly where?: CondNode;
};

const EOF_TOKEN: Token = { t: "eof" };

const AGG_FNS: ReadonlySet<string> = new Set<AggFn>([
  "LISTAGG",
  "COUNT",
  "SUM",
  "MIN",
  "MAX",
  "AVG",
]);

function isAggFn(name: string): name is AggFn {
  return AGG_FNS.has(name);
}

class Parser {
  private pos = 0;
  private readonly tokens: ReadonlyArray<Token>;
  constructor(tokens: ReadonlyArray<Token>) {
    this.tokens = tokens;
  }

  private peek(): Token {
    return this.tokens[this.pos] ?? EOF_TOKEN;
  }
  private next(): Token {
    return this.tokens[this.pos++] ?? EOF_TOKEN;
  }
  private peekOp(a: string, b?: string): string | undefined {
    const tok = this.peek();
    return tok.t === "op" && (tok.v === a || tok.v === b) ? tok.v : undefined;
  }
  private isKeyword(word: string): boolean {
    const tok = this.peek();
    return tok.t === "ident" && tok.v.toUpperCase() === word;
  }
  private eatKeyword(word: string): boolean {
    if (this.isKeyword(word)) {
      this.pos++;
      return true;
    }
    return false;
  }
  private expectKeyword(word: string): void {
    if (!this.eatKeyword(word)) {
      throw new InspectCsvqError({ message: `expected ${word}` });
    }
  }
  private expectPunct(sym: string): void {
    const tok = this.next();
    if (tok.t !== "punct" || tok.v !== sym) {
      throw new InspectCsvqError({ message: `expected '${sym}'` });
    }
  }
  private isPunct(sym: string): boolean {
    const tok = this.peek();
    return tok.t === "punct" && tok.v === sym;
  }

  parse(): SelectStmt {
    this.expectKeyword("SELECT");
    const select = this.parseSelectExpr();
    if (this.eatKeyword("AS")) {
      const tok = this.next();
      if (tok.t !== "ident") throw new InspectCsvqError({ message: "expected alias after AS" });
    }
    this.expectKeyword("FROM");
    const tableTok = this.next();
    if (tableTok.t !== "btick") {
      throw new InspectCsvqError({ message: "expected a backtick-quoted CSV table name" });
    }
    // A bare ident here is a table alias unless it's the WHERE keyword.
    if (this.peek().t === "ident" && !this.isKeyword("WHERE")) {
      this.pos++;
    }
    let where: CondNode | undefined;
    if (this.eatKeyword("WHERE")) {
      where = this.parseCondition();
    }
    if (this.isPunct(";")) this.pos++;
    if (this.peek().t !== "eof") {
      throw new InspectCsvqError({ message: "unexpected trailing tokens" });
    }
    return { ...select, table: tableTok.v, where };
  }

  private parseSelectExpr(): SelectExpr {
    const tok = this.peek();
    const after = this.tokens[this.pos + 1];
    if (tok.t === "ident" && after?.t === "punct" && after.v === "(") {
      const fn = tok.v.toUpperCase();
      if (isAggFn(fn)) {
        return { agg: this.parseAgg(fn) };
      }
    }
    return { expr: this.parseValueExpr() };
  }

  private parseAgg(fn: AggFn): AggNode {
    this.pos++;
    this.expectPunct("(");
    if (fn === "COUNT" && this.peekOp("*") !== undefined) {
      this.pos++;
      this.expectPunct(")");
      return { fn, star: true };
    }
    const col = this.parseColRef();
    if (fn === "LISTAGG") {
      this.expectPunct(",");
      const sepTok = this.next();
      if (sepTok.t !== "str")
        throw new InspectCsvqError({ message: "LISTAGG separator must be a string" });
      this.expectPunct(")");
      return { fn, col, sep: sepTok.v };
    }
    this.expectPunct(")");
    return { fn, col };
  }

  private parseColRef(): string {
    const tok = this.next();
    if (tok.t !== "ident") throw new InspectCsvqError({ message: "expected a column reference" });
    if (this.isPunct(".")) {
      this.pos++;
      const col = this.next();
      if (col.t !== "ident") throw new InspectCsvqError({ message: "expected column after '.'" });
      return col.v; // alias prefix ignored (single table)
    }
    return tok.v;
  }

  private parseCondition(): CondNode {
    return this.parseOr();
  }
  private parseOr(): CondNode {
    let left = this.parseAnd();
    while (this.eatKeyword("OR")) {
      left = { k: "or", l: left, r: this.parseAnd() };
    }
    return left;
  }
  private parseAnd(): CondNode {
    let left = this.parseNot();
    while (this.eatKeyword("AND")) {
      left = { k: "and", l: left, r: this.parseNot() };
    }
    return left;
  }
  private parseNot(): CondNode {
    if (this.eatKeyword("NOT")) {
      return { k: "not", e: this.parseNot() };
    }
    return this.parsePredicate();
  }
  private parsePredicate(): CondNode {
    if (this.isPunct("(")) {
      this.pos++;
      const cond = this.parseCondition();
      this.expectPunct(")");
      return cond;
    }
    const left = this.parseValueExpr();
    if (this.eatKeyword("IS")) {
      const negated = this.eatKeyword("NOT");
      this.expectKeyword("NULL");
      return { k: "isnull", e: left, negated };
    }
    const opTok = this.peek();
    if (opTok.t === "op" && ["=", "<>", "!=", "<", ">", "<=", ">="].includes(opTok.v)) {
      this.pos++;
      const right = this.parseValueExpr();
      return { k: "cmp", op: opTok.v, l: left, r: right };
    }
    throw new InspectCsvqError({ message: "expected a comparison operator" });
  }

  private parseValueExpr(): ValNode {
    return this.parseConcat();
  }
  private parseConcat(): ValNode {
    let left = this.parseArith();
    for (let op = this.peekOp("||"); op !== undefined; op = this.peekOp("||")) {
      this.pos++;
      left = { k: "binop", op, l: left, r: this.parseArith() };
    }
    return left;
  }
  private parseArith(): ValNode {
    let left = this.parseTerm();
    for (let op = this.peekOp("+", "-"); op !== undefined; op = this.peekOp("+", "-")) {
      this.pos++;
      left = { k: "binop", op, l: left, r: this.parseTerm() };
    }
    return left;
  }
  private parseTerm(): ValNode {
    let left = this.parseFactor();
    for (let op = this.peekOp("*", "/"); op !== undefined; op = this.peekOp("*", "/")) {
      this.pos++;
      left = { k: "binop", op, l: left, r: this.parseFactor() };
    }
    return left;
  }
  private parseFactor(): ValNode {
    const tok = this.peek();
    if (tok.t === "num") {
      this.pos++;
      return { k: "num", n: tok.v };
    }
    if (tok.t === "str") {
      this.pos++;
      return { k: "str", s: tok.v };
    }
    if (tok.t === "punct" && tok.v === "(") {
      this.pos++;
      const inner = this.parseValueExpr();
      this.expectPunct(")");
      return inner;
    }
    if (tok.t === "ident") {
      const next = this.tokens[this.pos + 1];
      if (next?.t === "punct" && next.v === "(") {
        const fn = tok.v.toUpperCase();
        if (fn === "FLOAT") {
          this.pos += 2;
          const e = this.parseValueExpr();
          this.expectPunct(")");
          return { k: "float", e };
        }
        if (fn === "REPLACE") {
          this.pos += 2;
          const e = this.parseValueExpr();
          this.expectPunct(",");
          const search = this.next();
          if (search.t !== "str")
            throw new InspectCsvqError({ message: "REPLACE search must be a string" });
          this.expectPunct(",");
          const replacement = this.next();
          if (replacement.t !== "str") {
            throw new InspectCsvqError({ message: "REPLACE replacement must be a string" });
          }
          this.expectPunct(")");
          return { k: "replace", e, search: search.v, replacement: replacement.v };
        }
      }
      return { k: "col", name: this.parseColRef() };
    }
    throw new InspectCsvqError({ message: "expected a value" });
  }
}

type EvalValue =
  | { readonly kind: "null" }
  | { readonly kind: "num"; readonly n: number }
  | { readonly kind: "str"; readonly s: string };

const NULL_VALUE: EvalValue = { kind: "null" };

const STRICT_NUMERIC = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;

function toNumber(value: EvalValue): number | undefined {
  if (value.kind === "num") return value.n;
  if (value.kind === "str" && STRICT_NUMERIC.test(value.s)) {
    const n = Number(value.s);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

function toStringValue(value: EvalValue): string {
  if (value.kind === "str") return value.s;
  if (value.kind === "num") return String(value.n);
  return "";
}

function evalVal(node: ValNode, table: CsvTable, row: ReadonlyArray<string>): EvalValue {
  switch (node.k) {
    case "num":
      return { kind: "num", n: node.n };
    case "str":
      return { kind: "str", s: node.s };
    case "col": {
      const index = table.columns.get(node.name.toLowerCase());
      if (index === undefined) {
        throw new InspectCsvqError({ message: `unknown column: ${node.name}` });
      }
      return { kind: "str", s: row[index] ?? "" };
    }
    case "binop": {
      if (node.op === "||") {
        return {
          kind: "str",
          s:
            toStringValue(evalVal(node.l, table, row)) + toStringValue(evalVal(node.r, table, row)),
        };
      }
      const l = toNumber(evalVal(node.l, table, row));
      const r = toNumber(evalVal(node.r, table, row));
      if (l === undefined || r === undefined) return NULL_VALUE;
      switch (node.op) {
        case "+":
          return { kind: "num", n: l + r };
        case "-":
          return { kind: "num", n: l - r };
        case "*":
          return { kind: "num", n: l * r };
        case "/":
          return r === 0 ? NULL_VALUE : { kind: "num", n: l / r };
        default:
          throw new InspectCsvqError({ message: `unsupported operator: ${node.op}` });
      }
    }
    case "float": {
      const n = Number(toStringValue(evalVal(node.e, table, row)));
      return Number.isFinite(n) ? { kind: "num", n } : NULL_VALUE;
    }
    case "replace": {
      const value = toStringValue(evalVal(node.e, table, row));
      return { kind: "str", s: value.replaceAll(node.search, node.replacement) };
    }
  }
}

type Tri = true | false | null;

function compareValues(op: string, left: EvalValue, right: EvalValue): Tri {
  if (left.kind === "null" || right.kind === "null") return null;
  const ln = toNumber(left);
  const rn = toNumber(right);
  let cmp: number;
  if (ln !== undefined && rn !== undefined) {
    cmp = ln < rn ? -1 : ln > rn ? 1 : 0;
  } else {
    const ls = toStringValue(left);
    const rs = toStringValue(right);
    cmp = ls < rs ? -1 : ls > rs ? 1 : 0;
  }
  switch (op) {
    case "=":
      return cmp === 0;
    case "<>":
    case "!=":
      return cmp !== 0;
    case "<":
      return cmp < 0;
    case ">":
      return cmp > 0;
    case "<=":
      return cmp <= 0;
    case ">=":
      return cmp >= 0;
    default:
      throw new InspectCsvqError({ message: `unsupported comparison: ${op}` });
  }
}

function evalCond(node: CondNode, table: CsvTable, row: ReadonlyArray<string>): Tri {
  switch (node.k) {
    case "or": {
      const l = evalCond(node.l, table, row);
      const r = evalCond(node.r, table, row);
      if (l === true || r === true) return true;
      if (l === false && r === false) return false;
      return null;
    }
    case "and": {
      const l = evalCond(node.l, table, row);
      const r = evalCond(node.r, table, row);
      if (l === false || r === false) return false;
      if (l === true && r === true) return true;
      return null;
    }
    case "not": {
      const e = evalCond(node.e, table, row);
      return e === null ? null : !e;
    }
    case "cmp":
      return compareValues(node.op, evalVal(node.l, table, row), evalVal(node.r, table, row));
    case "isnull": {
      // CSV cells are never NULL, so `IS NULL` is always false here (and the
      // negated form always true). Computed expressions can be NULL.
      const value = evalVal(node.e, table, row);
      const isNull = value.kind === "null";
      return node.negated ? !isNull : isNull;
    }
  }
}

function matchedRows(stmt: SelectStmt, table: CsvTable): Array<ReadonlyArray<string>> {
  if (stmt.where === undefined) return [...table.rows];
  const where = stmt.where;
  return table.rows.filter((row) => evalCond(where, table, row) === true);
}

function columnIndex(table: CsvTable, name: string): number {
  const index = table.columns.get(name.toLowerCase());
  if (index === undefined) throw new InspectCsvqError({ message: `unknown column: ${name}` });
  return index;
}

function evalAggregate(
  agg: AggNode,
  table: CsvTable,
  rows: Array<ReadonlyArray<string>>,
): Option.Option<string> {
  if (agg.star === true) {
    return Option.some(String(rows.length));
  }
  // Resolves the column before checking any rows, so an unknown column always errors —
  // matching csvq's schema validation, even when the matched set would otherwise be empty.
  const index = columnIndex(table, agg.col);
  if (agg.fn === "COUNT") {
    // CSV cells are never NULL, so COUNT(col) == COUNT(*) == the matched-row count.
    return Option.some(String(rows.length));
  }
  if (agg.fn === "LISTAGG") {
    if (rows.length === 0) return Option.none();
    return Option.some(rows.map((row) => row[index] ?? "").join(agg.sep ?? ""));
  }
  // SUM / MIN / MAX / AVG over the strictly-numeric matched cells.
  const nums = rows
    .map((row) => toNumber({ kind: "str", s: row[index] ?? "" }))
    .filter((n): n is number => n !== undefined);
  if (nums.length === 0) return Option.none();
  switch (agg.fn) {
    case "SUM":
      return Option.some(String(nums.reduce((a, b) => a + b, 0)));
    case "AVG":
      return Option.some(String(nums.reduce((a, b) => a + b, 0) / nums.length));
    case "MIN":
      return Option.some(String(Math.min(...nums)));
    case "MAX":
      return Option.some(String(Math.max(...nums)));
  }
}

/**
 * Provides the parsed CSV table for a backtick-quoted table name (e.g.
 * `locks.csv`). Returns `undefined` when the table does not exist, which the
 * evaluator surfaces as an error (→ the rule's STATUS cell).
 */
export type CsvTableProvider = (name: string) => CsvTable | undefined;

/**
 * Evaluates a csvq rule query to its scalar first-column result.
 *
 * Returns `Option.none()` when an aggregate matches zero rows (csvq NULL) or a non-aggregate
 * select matches no rows — both render as a passing rule with a `-` matches cell. Returns
 * `Option.some(value)` otherwise, including `Option.some("")` for a valid empty string.
 *
 * Throws `InspectCsvqError` (using csvq's own error text) for unsupported grammar or an unknown
 * table/column; the rule evaluator turns it into the STATUS cell.
 */
export function evalCsvqScalar(query: string, provider: CsvTableProvider): Option.Option<string> {
  const duplicateIndexes = evalDuplicateIndexesQuery(query, provider);
  if (duplicateIndexes !== undefined) return duplicateIndexes;

  const stmt = new Parser(tokenize(query)).parse();
  const table = provider(stmt.table);
  if (table === undefined) {
    throw new InspectCsvqError({ message: `table not found: ${stmt.table}` });
  }
  const rows = matchedRows(stmt, table);
  if (stmt.agg !== undefined) {
    return evalAggregate(stmt.agg, table, rows);
  }
  // Plain scalar select: first matched row's expression, or none (ErrNoRows).
  const first = rows[0];
  return first === undefined
    ? Option.none()
    : Option.some(toStringValue(evalVal(stmt.expr, table, first)));
}

const DUPLICATE_INDEXES_QUERY =
  "SELECT LISTAGG(i.name, ',') AS match FROM `index_stats.csv` AS i JOIN (SELECT `table`, columns FROM `index_stats.csv` GROUP BY `table`, columns HAVING COUNT(*) > 1) AS d ON i.`table` = d.`table` AND i.columns = d.columns";

function evalDuplicateIndexesQuery(
  query: string,
  provider: CsvTableProvider,
): Option.Option<string> | undefined {
  if (query.trim().replace(/;$/, "") !== DUPLICATE_INDEXES_QUERY) return undefined;
  const table = provider("index_stats.csv");
  if (table === undefined) {
    throw new InspectCsvqError({ message: "table not found: index_stats.csv" });
  }
  const nameIndex = columnIndex(table, "name");
  const tableIndex = columnIndex(table, "table");
  const columnsIndex = columnIndex(table, "columns");
  const groups = new Map<string, number>();
  for (const row of table.rows) {
    const key = `${row[tableIndex] ?? ""}\u0000${row[columnsIndex] ?? ""}`;
    groups.set(key, (groups.get(key) ?? 0) + 1);
  }
  const matches = table.rows
    .filter((row) => {
      const key = `${row[tableIndex] ?? ""}\u0000${row[columnsIndex] ?? ""}`;
      return (groups.get(key) ?? 0) > 1;
    })
    .map((row) => row[nameIndex] ?? "");
  return matches.length === 0 ? Option.none() : Option.some(matches.join(","));
}
