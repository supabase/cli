import type { Node as SqlNode, SelectStmt } from "@libpg-query/parser";
import { parseReturn } from "./plpgsql.ts";
import { readsSubject } from "./supabase.ts";
import { Effect } from "effect";
import type { Source } from "./intent.ts";
import type { Column, Inventory, Policy, Table } from "./catalog.ts";
import { constant, negate, type Predicate } from "./predicate.ts";

type Helper = Policy["helpers"][number];
export type HelperPlan = { expr: SqlNode; helper: Helper };

function singleTarget(stmt: SelectStmt | undefined) {
  if (
    !stmt ||
    stmt.op !== "SETOP_NONE" ||
    stmt.targetList?.length !== 1 ||
    stmt.fromClause ||
    stmt.whereClause ||
    stmt.distinctClause ||
    stmt.intoClause ||
    stmt.groupClause ||
    stmt.havingClause ||
    stmt.windowClause ||
    stmt.valuesLists ||
    stmt.sortClause ||
    stmt.limitOffset ||
    stmt.limitCount ||
    stmt.lockingClause ||
    stmt.withClause
  )
    return undefined;
  const target = stmt.targetList[0];
  return target && "ResTarget" in target ? target.ResTarget.val : undefined;
}

export const prepareHelpers = Effect.fn("DbRls.prepareHelpers")(function* (db: Inventory) {
  if (db.version < 170000 || db.version >= 180000) return db;
  const eligible = new Map<number, Helper>();
  for (const t of db.tables)
    for (const p of t.policies)
      for (const h of p.helpers) {
        if (h.source) eligible.set(h.oid, h);
      }
  if (!eligible.size) return db;
  const parser = yield* Effect.tryPromise(() => import("@libpg-query/parser")).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!parser) return db;
  const ready = yield* Effect.tryPromise(() => parser.loadModule()).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!ready) return db;
  const plans = new Map<number, HelperPlan>();
  const subjects = new Set<number>();
  for (const helper of eligible.values()) {
    const source = helper.source;
    if (!source || source.includes("\0")) continue;
    const stmt = yield* Effect.try(() => {
      if (helper.language === "sql") return parser.parseSync(source);
      if (helper.language !== "plpgsql") return undefined;
      const body = parseReturn(parser, source);
      if (!body) return undefined;
      if (helper.returns === 2950) {
        if (readsSubject(parser, body)) subjects.add(helper.oid);
        return undefined;
      }
      // DECLARE can introduce aliases that are absent from the returned datum list.
      if (body.locals.length || !/^\s*begin\b/i.test(source) || helper.names.includes("found"))
        return undefined;
      return parser.parseSync(`select ${body.query}`);
    }).pipe(Effect.orElseSucceed(() => undefined));
    const root = stmt?.stmts?.[0]?.stmt;
    if (!root || stmt?.stmts?.length !== 1 || !("SelectStmt" in root)) continue;
    const expr = singleTarget(root.SelectStmt);
    if (expr) plans.set(helper.oid, { expr, helper });
  }
  yield* Effect.annotateCurrentSpan({
    "rls.helper_count": eligible.size,
    "rls.single_expression": plans.size,
  });
  return {
    ...db,
    tables: db.tables.map((t) => ({
      ...t,
      helpers: plans,
      subjects: new Set(
        t.policies.flatMap((p) =>
          p.helpers.filter((h) => h.source && subjects.has(h.oid)).map((h) => h.oid),
        ),
      ),
    })),
  };
});

export function helperCondition(helper: Helper, plan?: HelperPlan) {
  if (helper.reason) return helper.reason;
  if (!plan) return helper.source ? "unresolved_body" : "helper";
  const { expr } = plan;
  if ("FuncCall" in expr)
    return expr.FuncCall.args?.some((arg) => "SubLink" in arg)
      ? "delegated_lookup"
      : "delegated_call";
  if ("SubLink" in expr) return "relational_expression";
  return "helper";
}

function sqlName(n: SqlNode | undefined) {
  return n && "String" in n ? n.String.sval : undefined;
}

function reference(n: SqlNode | undefined, alias: string, column: string) {
  const fields = n && "ColumnRef" in n ? n.ColumnRef.fields : undefined;
  return fields?.length === 2 && sqlName(fields[0]) === alias && sqlName(fields[1]) === column;
}

function equality(
  n: SqlNode | undefined,
  alias: string,
  column: string,
  match: (v: SqlNode | undefined) => boolean,
) {
  if (!n || !("A_Expr" in n)) return false;
  const { kind, name, lexpr, rexpr } = n.A_Expr;
  return (
    kind === "AEXPR_OP" &&
    name?.length === 1 &&
    sqlName(name[0]) === "=" &&
    ((reference(lexpr, alias, column) && match(rexpr)) ||
      (reference(rexpr, alias, column) && match(lexpr)))
  );
}

function lookup(
  n: SqlNode | undefined,
  table: Table,
  helper: Helper,
  kind: "EXISTS_SUBLINK" | "EXPR_SUBLINK",
) {
  if (!n || !("SubLink" in n) || n.SubLink.subLinkType !== kind) return undefined;
  const stmt = n.SubLink.subselect;
  if (!stmt || !("SelectStmt" in stmt)) return undefined;
  const { fromClause, whereClause, ...rest } = stmt.SelectStmt;
  const target = singleTarget(rest);
  const item = fromClause?.[0];
  if (!target || !whereClause || fromClause?.length !== 1 || !item || !("RangeVar" in item))
    return undefined;
  const rel = item.RangeVar;
  const alias = rel.alias?.aliasname;
  if (
    !alias ||
    helper.names.includes(alias) ||
    rel.alias?.colnames ||
    rel.catalogname ||
    !rel.inh ||
    rel.schemaname !== table.schema ||
    rel.relname !== table.table
  )
    return undefined;
  return { alias, target, where: whereClause };
}

export function helperMembership(
  plan: HelperPlan,
  inner: Table,
  spec: NonNullable<Source["relationship"]>,
  via: Table | undefined,
) {
  const { helper, expr } = plan;
  if (
    !helper.fixed ||
    helper.strict ||
    !helper.stable ||
    helper.arguments.length !== 1 ||
    helper.arguments[0] !== 2950
  )
    return false;
  const members = lookup(expr, inner, helper, "EXISTS_SUBLINK");
  if (
    !members ||
    !("A_Const" in members.target) ||
    members.target.A_Const.ival?.ival !== 1 ||
    !("BoolExpr" in members.where) ||
    members.where.BoolExpr.boolop !== "AND_EXPR"
  )
    return false;
  const { alias } = members;
  const terms = members.where.BoolExpr.args;
  const parameter = (v: SqlNode | undefined) => !!v && "ParamRef" in v && v.ParamRef.number === 1;
  const matchesKey = (v: SqlNode | undefined) => {
    if (!spec.via || !via) return !spec.via && !via && parameter(v);
    const link = lookup(v, via, helper, "EXPR_SUBLINK");
    return (
      !!link &&
      reference(link.target, link.alias, spec.via.key) &&
      equality(link.where, link.alias, spec.via.id, parameter)
    );
  };
  const active = spec.active;
  return (
    terms?.length === 2 + Number(!!active) &&
    terms.some((n) => equality(n, alias, spec.key, matchesKey)) &&
    terms.some((n) =>
      equality(
        n,
        alias,
        spec.subject,
        (v) => !!v && "SQLValueFunction" in v && v.SQLValueFunction.op === "SVFOP_CURRENT_USER",
      ),
    ) &&
    (!active || terms.some((n) => reference(n, alias, active)))
  );
}

function parameter(n: SqlNode | undefined, h: Helper) {
  if (!n) return -1;
  if ("ParamRef" in n) return (n.ParamRef.number ?? 0) - 1;
  if ("ColumnRef" in n) {
    const fields = n.ColumnRef.fields;
    const name = fields?.[0];
    if (fields?.length === 1 && name && "String" in name && name.String.sval)
      return h.names.indexOf(name.String.sval);
  }
  return -1;
}

export function scalar(
  plan: HelperPlan,
  args: readonly (Predicate | undefined)[],
  columns: readonly (Column | undefined)[],
): Predicate | undefined {
  const { helper: h, expr } = plan;
  if (args.length !== h.arguments.length) return undefined;
  // A STRICT function suppresses execution on NULL, even if its expression would return true.
  if (h.strict && (args.length !== 1 || parameter(expr, h) !== 0)) return undefined;
  function lower(n: SqlNode | undefined, depth: number): Predicate | undefined {
    if (!n || depth > 32) return undefined;
    const arg = parameter(n, h);
    if (arg >= 0) return h.arguments[arg] === 16 ? args[arg] : undefined;
    if ("A_Const" in n) {
      if (n.A_Const.isnull) return constant(null);
      if (n.A_Const.boolval) return constant(n.A_Const.boolval.boolval === true);
    }
    if ("BoolExpr" in n) {
      const terms = n.BoolExpr.args?.map((child) => lower(child, depth + 1));
      if (!terms?.length || !terms.every((t) => t !== undefined)) return undefined;
      switch (n.BoolExpr.boolop) {
        case "NOT_EXPR":
          return terms.length === 1 && terms[0] ? negate(terms[0]) : undefined;
        case "AND_EXPR":
          return { kind: "and", terms };
        case "OR_EXPR":
          return { kind: "or", terms };
      }
    }
    if ("BooleanTest" in n || "NullTest" in n) {
      const arg = lower("BooleanTest" in n ? n.BooleanTest.arg : n.NullTest.arg, depth + 1);
      if (!arg) return undefined;
      const test = "BooleanTest" in n ? n.BooleanTest.booltesttype : n.NullTest.nulltesttype;
      switch (test) {
        case "IS_TRUE":
        case "IS_NOT_TRUE":
        case "IS_FALSE":
        case "IS_NOT_FALSE":
        case "IS_NULL":
        case "IS_NOT_NULL":
        case "IS_UNKNOWN":
        case "IS_NOT_UNKNOWN": {
          const p: Predicate = {
            kind: "is",
            arg,
            value: test.endsWith("TRUE") ? true : test.endsWith("FALSE") ? false : null,
          };
          return test.startsWith("IS_NOT_") ? negate(p) : p;
        }
      }
    }
    if ("A_Expr" in n && h.fixed && h.stable) {
      const { lexpr, rexpr, kind, name } = n.A_Expr;
      const op = name?.[0];
      if (kind !== "AEXPR_OP" || name?.length !== 1 || !op || !("String" in op)) return undefined;
      const i = parameter(lexpr, h);
      const column = columns[i];
      if (
        !column ||
        column.type !== 19 ||
        h.arguments[i] !== 19 ||
        !rexpr ||
        !("SQLValueFunction" in rexpr) ||
        rexpr.SQLValueFunction.op !== "SVFOP_CURRENT_USER"
      )
        return undefined;
      const match: Predicate = { kind: "role", column };
      return op.String.sval === "=" ? match : op.String.sval === "<>" ? negate(match) : undefined;
    }
    return undefined;
  }
  const term = lower(expr, 0);
  if (!term) return undefined;
  // A chain of wrappers repeating an argument can expand exponentially.
  const stack = [term];
  let remaining = 512;
  while (stack.length) {
    const p = stack.pop();
    if (!p || --remaining < 0) return undefined;
    if (p.kind === "not" || p.kind === "is") stack.push(p.arg);
    if (p.kind === "and" || p.kind === "or") stack.push(...p.terms);
  }
  return term;
}
