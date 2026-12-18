import type { Node as SqlNode, SelectStmt } from "@libpg-query/parser";
import { Effect } from "effect";
import { parameter, sqlName, type HelperPlan } from "./binding.ts";
import type { Helper, HelperLookup, LookupRelation, Table } from "./catalog.ts";
import { isPlainSelect } from "./cte.ts";
import { parseReturn } from "./plpgsql.ts";
import { requiredRow } from "./required-row.ts";
import {
  resolveSubjects,
  subjectBranches,
  subjectExpressions,
  type SubjectMap,
} from "./subject-map.ts";
import { readsSubject } from "./supabase.ts";

export interface LinkInputs {
  relations: readonly LookupRelation[];
  lookups: ReadonlySet<number>;
  subjects: ReadonlySet<number>;
  mappings: ReadonlyMap<number, readonly SubjectMap[]>;
}

function relation(stmt: SelectStmt) {
  const from = stmt.fromClause?.[0];
  if (stmt.fromClause?.length !== 1 || !from || !("RangeVar" in from)) return undefined;
  const r = from.RangeVar;
  if (!r.schemaname || !r.relname || r.catalogname || r.alias?.colnames || !r.inh) return undefined;
  return { schema: r.schemaname, relation: r.relname, alias: r.alias?.aliasname ?? r.relname };
}

function operator(n: SqlNode | undefined, name: string) {
  if (!n || !("A_Expr" in n)) return undefined;
  const op = n.A_Expr;
  return op.kind === "AEXPR_OP" && op.name?.length === 1 && sqlName(op.name[0]) === name
    ? op
    : undefined;
}

function scopeOf(query: SelectStmt, h: Helper, relations: readonly LookupRelation[]) {
  const ref = relation(query);
  if (!ref || h.names.includes(ref.alias)) return undefined;
  const rel = relations.find((r) => r.schema === ref.schema && r.relation === ref.relation);
  if (!rel) return undefined;
  const column = (n: SqlNode | undefined) => {
    if (!n || !("ColumnRef" in n)) return undefined;
    const fields = n.ColumnRef.fields;
    if (
      !fields ||
      !(fields.length === 1 || (fields.length === 2 && sqlName(fields[0]) === ref.alias))
    )
      return undefined;
    return rel.columns.find((c) => c.name === sqlName(fields.at(-1)));
  };
  // SQL resolves a simple column name before an identically named function argument.
  const argument = (n: SqlNode | undefined) => {
    if (n && "ColumnRef" in n) {
      const name = sqlName(n.ColumnRef.fields?.[0]);
      if (
        !name ||
        name === ref.alias ||
        column(n) ||
        ["ctid", "tableoid", "xmin", "xmax", "cmin", "cmax"].includes(name)
      )
        return -1;
    }
    return parameter(n, h);
  };
  const equality = (n: SqlNode | undefined) => {
    const op = operator(n, "=");
    if (!op) return undefined;
    for (const [a, b] of [
      [op.lexpr, op.rexpr],
      [op.rexpr, op.lexpr],
    ]) {
      const c = column(a);
      const index = argument(b);
      if (c && index >= 0 && c.type === h.arguments[index] && [20, 23, 2950].includes(c.type))
        return { index, column: c.name, type: c.type };
    }
    return undefined;
  };
  return { column, equality };
}

function lookup(stmt: SelectStmt, h: Helper, relations: readonly LookupRelation[]) {
  const { whereClause, ...shape } = stmt;
  const target = stmt.targetList?.[0];
  if (
    !isPlainSelect(shape) ||
    stmt.withClause ||
    stmt.targetList?.length !== 1 ||
    !target ||
    !("ResTarget" in target)
  )
    return undefined;
  const scope = scopeOf(stmt, h, relations);
  const input = scope?.equality(whereClause);
  const output = target.ResTarget.val;
  if (!scope || !input || !output) return undefined;
  const direct = scope.column(output);
  if (direct) return { index: input.index, type: direct.type };
  if (!("CoalesceExpr" in output)) return undefined;
  const args = output.CoalesceExpr.args;
  const first = args?.[0];
  if (args?.length !== 2 || !first || !("TypeCast" in first) || scope.column(args[1])?.type !== 20)
    return undefined;
  const type = first.TypeCast.typeName;
  const extract = operator(first.TypeCast.arg, "->>");
  if (
    type?.names?.length !== 2 ||
    sqlName(type.names[0]) !== "pg_catalog" ||
    sqlName(type.names[1]) !== "int8" ||
    type.arrayBounds ||
    type.typmods ||
    !extract?.rexpr ||
    !("A_Const" in extract.rexpr) ||
    !extract.rexpr.A_Const.sval ||
    scope.column(extract.lexpr)?.type !== 3802
  )
    return undefined;
  return { index: input.index, type: 20 };
}

function subquery(n: SqlNode | undefined) {
  if (!n || !("SubLink" in n) || n.SubLink.subLinkType !== "EXPR_SUBLINK") return undefined;
  const q = n.SubLink.subselect;
  return q && "SelectStmt" in q ? q.SelectStmt : undefined;
}

export function linkParameters(root: HelperPlan, relations: readonly LookupRelation[]) {
  let plan = root;
  let indices = plan.helper.arguments.map((_, i) => ({ index: i, lookup: false }));
  for (let depth = 0; depth <= 8; depth++) {
    const { helper, expr } = plan;
    if (!helper.stable || plan.blocker !== "helper_cte" || helper.variadic) return undefined;
    if ("SelectStmt" in expr) {
      if (helper.language !== "sql") return undefined;
      const row = requiredRow(expr.SelectStmt);
      const where = row?.source.whereClause;
      if (!row || !where || !("BoolExpr" in where) || where.BoolExpr.boolop !== "AND_EXPR")
        return undefined;
      const scope = scopeOf(row.source, helper, relations);
      if (!scope) return undefined;
      const equalities = (where.BoolExpr.args ?? []).flatMap((n) => {
        const eq = scope.equality(n);
        const arg = eq && indices[eq.index];
        return eq && arg && arg.index >= 0 ? [{ ...arg, column: eq.column, type: eq.type }] : [];
      });
      return { schema: row.schema, table: row.table, equalities };
    }
    if (!("FuncCall" in expr)) return undefined;
    const next = plan.calls.get(expr);
    const args = expr.FuncCall.args;
    if (!next || !args || args.length !== next.helper.arguments.length) return undefined;
    indices = args.map((n, i) => {
      const q = subquery(n);
      const link = q && helper.language === "sql" ? lookup(q, helper, relations) : undefined;
      const pos = link ? link.index : parameter(n, helper);
      const origin = indices[pos];
      if (!origin || (link?.type ?? helper.arguments[pos]) !== next.helper.arguments[i])
        return { index: -1, lookup: false };
      return { index: origin.index, lookup: origin.lookup || !!link };
    });
    plan = next;
  }
  return undefined;
}

export const prepareLinks = Effect.fn("DbRls.prepareLinks")(function* (
  tables: readonly Table[],
  roles: ReadonlyMap<string, ReadonlyMap<number, HelperPlan>>,
  load: HelperLookup,
  parser: typeof import("@libpg-query/parser"),
) {
  const helpers = tables.flatMap((t) => t.policies.flatMap((p) => p.helpers));
  if (!helpers.some((h) => h.defaultSubjects !== undefined)) return undefined;
  const requested = new Map<string, { schema: string; relation: string }>();
  function add(stmt: SelectStmt | undefined) {
    const ref = stmt && relation(stmt);
    if (ref)
      requested.set(JSON.stringify([ref.schema, ref.relation]), {
        schema: ref.schema,
        relation: ref.relation,
      });
  }
  for (const plans of roles.values())
    for (const plan of plans.values()) {
      if (plan.blocker !== "helper_cte") continue;
      if ("SelectStmt" in plan.expr) add(requiredRow(plan.expr.SelectStmt)?.source);
      if ("FuncCall" in plan.expr)
        for (const arg of plan.expr.FuncCall.args ?? []) add(subquery(arg));
    }
  const ids = new Map<number, SubjectMap[]>();
  const expressions = yield* Effect.try(() => subjectExpressions(parser)).pipe(
    Effect.orElseSucceed(() => new Map<string, number>()),
  );
  const sources = new Map<number, { stmt: SelectStmt; helper: Helper }>();
  const verified = new Map<number, boolean>();
  for (const h of helpers) {
    for (const sub of h.defaultSubjects ?? []) {
      if (verified.has(sub.oid)) continue;
      verified.set(
        sub.oid,
        yield* Effect.try(() => {
          const body = parseReturn(parser, sub.source);
          return !!body && readsSubject(parser, body);
        }).pipe(Effect.orElseSucceed(() => false)),
      );
    }
    const source = h.lookupSource;
    if (!source || sources.has(h.oid) || ids.has(h.oid)) continue;
    const stmt = yield* Effect.try(() => {
      const { stmts } = parser.parseSync(source);
      const n = stmts?.[0]?.stmt;
      return stmts?.length === 1 && n && "SelectStmt" in n ? n.SelectStmt : undefined;
    }).pipe(Effect.orElseSucceed(() => undefined));
    if (stmt && !h.arguments.length) {
      const branches = subjectBranches(stmt, expressions);
      if (!branches) continue;
      ids.set(h.oid, branches);
      for (const { schema, table } of branches)
        requested.set(JSON.stringify([schema, table]), { schema, relation: table });
    } else if (stmt) {
      add(stmt);
      sources.set(h.oid, { stmt, helper: h });
    }
  }
  if (!requested.size || requested.size > 256) return undefined;
  const { relations } = yield* load([], [], [...requested.values()]);
  const lookups = new Set<number>();
  for (const [id, { stmt, helper }] of sources) {
    const link = lookup(stmt, helper, relations);
    if (link?.index === 0 && link.type === 20) lookups.add(id);
  }
  const subjects = new Set([...verified].filter(([, ok]) => ok).map(([id]) => id));
  const mappings = new Map<number, readonly SubjectMap[]>();
  for (const [oid, branches] of ids) {
    const resolved = resolveSubjects(branches, relations);
    if (resolved) mappings.set(oid, resolved);
  }
  return { relations, lookups, subjects, mappings };
});
