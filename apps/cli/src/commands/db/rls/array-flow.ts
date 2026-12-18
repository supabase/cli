import type { Node, SelectStmt } from "@libpg-query/parser";
import { Schema } from "effect";
import { sqlName } from "./binding.ts";
import { isPlainSelect } from "./cte.ts";

export interface ArrayOrigin {
  schema: string;
  table: string;
  key: string;
  subject: string;
}

type Parser = typeof import("@libpg-query/parser");
type State = Map<string, ArrayOrigin | "unknown" | "null" | "empty">;
const isRecord = Schema.is(Schema.Record(Schema.String, Schema.Unknown));
function object(value: unknown) {
  return isRecord(value) ? value : undefined;
}
function queryOf(value: unknown, mode: number) {
  const expr = object(object(value)?.PLpgSQL_expr);
  return expr?.parseMode === mode && typeof expr.query === "string" ? expr.query : undefined;
}
function select(parser: Parser, query: string) {
  const statements = parser.parseSync(query).stmts;
  const stmt = statements?.length === 1 ? statements[0]?.stmt : undefined;
  return stmt && "SelectStmt" in stmt ? stmt.SelectStmt : undefined;
}
function expression(parser: Parser, query: string) {
  const sql = select(parser, "select " + query);
  const target = sql?.targetList?.[0];
  return sql &&
    isPlainSelect(sql) &&
    !sql.withClause &&
    !sql.fromClause &&
    sql.targetList?.length === 1 &&
    target &&
    "ResTarget" in target &&
    !target.ResTarget.name
    ? target.ResTarget.val
    : undefined;
}
function variable(node: Node | undefined) {
  if (node && "ColumnRef" in node && node.ColumnRef.fields?.length === 1)
    return sqlName(node.ColumnRef.fields[0]);
}

/** Every reachable nonempty return must draw from the same caller-bound relation. */
export function arrayFlow(
  parser: Parser,
  source: string,
  argumentNames: readonly string[],
  callbacks: {
    isNull: (expr: Node) => boolean;
    select: (
      query: SelectStmt,
      origins: ReadonlyMap<string, ArrayOrigin>,
      variables: ReadonlySet<string>,
      arrays: ReadonlySet<string>,
    ) => ArrayOrigin | undefined;
  },
): ArrayOrigin | undefined {
  if (
    source.length > 16384 ||
    source.includes("$flow$") ||
    !/^\s*(declare|begin)\b/i.test(source) ||
    /\b(alias|collate)\b|<<|#|\\/.test(source)
  )
    return;
  try {
    const raw = parser.parsePlPgSQLSync(
      "create function f() returns text[] language plpgsql as $flow$" + source + "$flow$",
    );
    const funcs = object(raw)?.plpgsql_funcs;
    if (!Array.isArray(funcs) || funcs.length !== 1) return;
    const fn = object(object(funcs[0])?.PLpgSQL_function);
    const datums = fn?.datums;
    const block = object(object(fn?.action)?.PLpgSQL_stmt_block);
    if (
      !Array.isArray(datums) ||
      !Array.isArray(block?.body) ||
      block.exceptions ||
      object(object(datums[0])?.PLpgSQL_var)?.refname !== "found"
    )
      return;
    const types = new Map<string, string>();
    const names = new Map<number, string>();
    const variables = new Set(["found", ...argumentNames]);
    const arrays = new Set<string>();
    const initial: State = new Map();
    for (let i = 1; i < datums.length; i++) {
      const datum = object(datums[i]);
      if (datum?.PLpgSQL_row) continue;
      const local = object(datum?.PLpgSQL_var);
      const name = local?.refname;
      const rawType = object(object(local?.datatype)?.PLpgSQL_type)?.typname;
      const type = typeof rawType === "string" ? rawType.toLowerCase() : undefined;
      if (
        !local ||
        typeof name !== "string" ||
        !/^[a-z_][a-z0-9_]*$/.test(name) ||
        variables.has(name) ||
        Object.keys(local).some((key) => !["lineno", "refname", "datatype"].includes(key)) ||
        typeof type !== "string" ||
        !["text", "text[]", "jsonb"].includes(type)
      )
        return;
      types.set(name, type);
      names.set(i, name);
      variables.add(name);
      if (type === "text[]") arrays.add(name);
      initial.set(name, "null");
    }
    function evaluate(node: Node, state: State, type: string) {
      if ("A_Const" in node) {
        if (node.A_Const.isnull) return "null";
        if (type === "text[]" && node.A_Const.sval?.sval === "{}") return "empty";
      }
      if (type === "text" && callbacks.isNull(node)) return "null";
      const name = variable(node);
      return name && types.get(name) === type ? (state.get(name) ?? "unknown") : "unknown";
    }
    let origin: ArrayOrigin | undefined;
    let budget = 512;
    function run(stmts: readonly unknown[], state: State, depth: number): boolean {
      if (depth > 12) return false;
      for (const [index, entry] of stmts.entries()) {
        if (--budget < 0) return false;
        const stmt = object(entry);
        if (!stmt || Object.keys(stmt).length !== 1) return false;
        const tag = Object.keys(stmt)[0];
        const data = tag && object(stmt[tag]);
        if (!data) return false;
        if (tag === "PLpgSQL_stmt_return") {
          const query = queryOf(data.expr, 2);
          const node = query && expression(parser, query);
          if (!node) return false;
          const result = evaluate(node, state, "text[]");
          if (typeof result === "string") return result !== "unknown";
          origin ??= result;
          return (
            origin.schema === result.schema &&
            origin.table === result.table &&
            origin.key === result.key &&
            origin.subject === result.subject
          );
        }
        if (tag === "PLpgSQL_stmt_assign") {
          const dest = typeof data.varno === "number" && names.get(data.varno);
          const assignment = queryOf(data.expr, 3)?.match(
            /^([a-z_][a-z0-9_]*)\s*:?=\s*([\s\S]+)$/i,
          );
          if (!dest || !assignment || assignment[1]?.toLowerCase() !== dest || !assignment[2])
            return false;
          const node = expression(parser, assignment[2]);
          if (!node) return false;
          state.set(dest, evaluate(node, state, types.get(dest) ?? ""));
        } else if (tag === "PLpgSQL_stmt_execsql") {
          const fields = object(object(data.target)?.PLpgSQL_row)?.fields;
          if (!data.into || !Array.isArray(fields) || fields.length !== 1) return false;
          const field = object(fields[0]);
          const dest = typeof field?.varno === "number" && names.get(field.varno);
          const sql = queryOf(data.sqlstmt, 0);
          const query = sql && select(parser, sql);
          if (!dest || field?.name !== dest || !query) return false;
          const origins = new Map<string, ArrayOrigin>();
          for (const [name, value] of state)
            if (typeof value === "object") origins.set(name, value);
          state.set(
            dest,
            arrays.has(dest)
              ? (callbacks.select(query, origins, variables, arrays) ?? "unknown")
              : "unknown",
          );
        } else if (tag === "PLpgSQL_stmt_if") {
          const sql = queryOf(data.cond, 2);
          const cond = sql && expression(parser, sql);
          const yes = data.then_body ?? [];
          const otherwise = data.else_body ?? [];
          const elsif = data.elsif_list ?? [];
          if (
            !cond ||
            !Array.isArray(yes) ||
            !Array.isArray(otherwise) ||
            !Array.isArray(elsif) ||
            elsif.length > 12
          )
            return false;
          let no: readonly unknown[] = otherwise;
          for (const branch of [...elsif].reverse()) {
            const arm = object(object(branch)?.PLpgSQL_if_elsif);
            if (!arm) return false;
            no = [{ PLpgSQL_stmt_if: { cond: arm.cond, then_body: arm.stmts, else_body: no } }];
          }
          const rest = stmts.slice(index + 1);
          if ("NullTest" in cond) {
            const name = variable(cond.NullTest.arg);
            if (name && state.get(name) === "null") {
              return run(
                [...(cond.NullTest.nulltesttype === "IS_NULL" ? yes : no), ...rest],
                state,
                depth + 1,
              );
            }
          }
          return (
            run([...yes, ...rest], new Map(state), depth + 1) &&
            run([...no, ...rest], state, depth + 1)
          );
        } else return false;
      }
      return false;
    }
    return run(block.body, initial, 0) ? origin : undefined;
  } catch {
    return undefined;
  }
}
