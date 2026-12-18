import type { Node, SelectStmt } from "@libpg-query/parser";
import { isPlainSelect } from "./cte.ts";
import { sqlName } from "./binding.ts";
import type { LookupRelation } from "./catalog.ts";
import type { ArrayOrigin } from "./array-flow.ts";

function column(node: Node | undefined, alias?: string) {
  if (!node || !("ColumnRef" in node)) return;
  const fields = node.ColumnRef.fields;
  if (fields?.length === 1 || (fields?.length === 2 && alias && sqlName(fields[0]) === alias))
    return sqlName(fields.at(-1));
}
function textCast(node: Node | undefined) {
  if (!node || !("TypeCast" in node)) return;
  const type = node.TypeCast.typeName;
  const names = type?.names?.map(sqlName);
  if (!names || type?.arrayBounds || type?.typmods || type?.setof || names.at(-1) !== "text")
    return;
  if (names.length === 1 || (names.length === 2 && names[0] === "pg_catalog"))
    return node.TypeCast.arg;
}
function args(node: Node | undefined, name: string) {
  if (!node || !("FuncCall" in node)) return;
  const call = node.FuncCall;
  if (
    call.agg_filter ||
    call.agg_order ||
    call.agg_distinct ||
    call.over ||
    call.agg_star ||
    call.func_variadic ||
    call.agg_within_group ||
    call.funcformat !== "COERCE_EXPLICIT_CALL"
  )
    return;
  const parts = call.funcname?.map(sqlName) ?? [];
  if (
    name === "uid"
      ? parts.length === 2 && parts[0] === "auth"
      : parts.length === 1 || (parts.length === 2 && parts[0] === "pg_catalog")
  ) {
    if (parts.at(-1) === name) return call.args ?? [];
  }
}
function unary(node: Node | undefined, name: string) {
  const inputs = args(node, name);
  return inputs?.length === 1 ? inputs[0] : undefined;
}
function filters(node: Node | undefined): Node[] {
  if (!node) return [];
  return "BoolExpr" in node && node.BoolExpr.boolop === "AND_EXPR"
    ? (node.BoolExpr.args ?? []).flatMap(filters)
    : [node];
}
function equality(node: Node, kind: "AEXPR_OP" | "AEXPR_OP_ANY") {
  if (!("A_Expr" in node)) return;
  const expr = node.A_Expr;
  return expr.kind === kind && expr.name?.length === 1 && sqlName(expr.name[0]) === "="
    ? expr
    : undefined;
}

export type Projection = { key: "uuid" | "text"; filter: "uuid" | "text" | "subset" | "unnest" };

export function arraySelect(
  query: SelectStmt,
  origins: ReadonlyMap<string, ArrayOrigin>,
  variables: ReadonlySet<string>,
  relations: readonly LookupRelation[],
  arrays: ReadonlySet<string>,
  requireProjection: (projection: Projection) => void,
): ArrayOrigin | undefined {
  const from = query.fromClause?.[0],
    target = query.targetList?.[0];
  if (
    query.fromClause?.length !== 1 ||
    !from ||
    query.targetList?.length !== 1 ||
    !target ||
    !("ResTarget" in target) ||
    query.withClause ||
    !isPlainSelect({ ...query, whereClause: undefined })
  )
    return;
  const item = unary(target.ResTarget.val, "array_agg");
  if (!item) return;
  const conditions = filters(query.whereClause);
  if ("RangeFunction" in from) {
    const range = from.RangeFunction;
    const fn = range.functions?.[0];
    const items = fn && "List" in fn ? fn.List.items : undefined;
    const alias = range.alias?.aliasname;
    const source = column(unary(items?.[0], "unnest"));
    if (
      !alias ||
      variables.has(alias) ||
      range.alias?.colnames?.length ||
      range.ordinality ||
      range.is_rowsfrom ||
      range.functions?.length !== 1 ||
      items?.length !== 2 ||
      !source ||
      !arrays.has(source) ||
      column(item) !== alias
    )
      return;
    for (const cond of conditions) {
      const comparison = equality(cond, "AEXPR_OP_ANY");
      const allowed = column(comparison?.rexpr);
      if (!allowed || allowed === alias || column(comparison?.lexpr, alias) !== alias) continue;
      const origin = origins.get(allowed);
      if (origin) {
        requireProjection({ key: "text", filter: "unnest" });
        return origin;
      }
    }
    return;
  }
  if (!("RangeVar" in from)) return;
  const rel = from.RangeVar;
  if (!rel.relname || rel.catalogname || rel.alias?.colnames || !rel.inh) return;
  const binding = relations.find(
    (r) => r.relation === rel.relname && r.requestedSchema === (rel.schemaname ?? "public"),
  );
  if (!binding?.ordinary || (!rel.schemaname && !binding.publicUnshadowed)) return;
  const alias = rel.alias?.aliasname ?? rel.relname;
  const bound = (node: Node | undefined) => {
    const name = column(node, alias);
    if (!name || variables.has(name)) return;
    return binding.columns.find(
      (c) => c.name === name && c.deterministic && (c.type === 25 || c.type === 2950),
    );
  };
  const key = bound(textCast(item) ?? item);
  if (!key || (key.type === 2950 && !textCast(item))) return;
  const keyType = key.type === 25 ? "text" : "uuid";
  for (const cond of conditions) {
    const subset = equality(cond, "AEXPR_OP_ANY");
    if (subset) {
      const allowed = column(subset.rexpr);
      if (!allowed || allowed === alias || binding.columns.some((c) => c.name === allowed))
        continue;
      const origin = origins.get(allowed);
      const left = textCast(subset.lexpr) ?? subset.lexpr;
      if (origin && bound(left) === key && (key.type === 25 || textCast(subset.lexpr))) {
        requireProjection({ key: keyType, filter: "subset" });
        return origin;
      }
    }
    const eq = equality(cond, "AEXPR_OP");
    if (!eq) continue;
    for (const [left, right] of [
      [eq.lexpr, eq.rexpr],
      [eq.rexpr, eq.lexpr],
    ]) {
      const subject = bound(left);
      if (!subject) continue;
      const uid = subject.type === 25 ? textCast(right) : right;
      if (args(uid, "uid")?.length !== 0) continue;
      requireProjection({ key: keyType, filter: subject.type === 25 ? "text" : "uuid" });
      return {
        schema: binding.schema,
        table: binding.relation,
        key: key.name,
        subject: subject.name,
      };
    }
  }
}
