import type { Node as SqlNode, SelectStmt } from "@libpg-query/parser";
import { isPlainSelect } from "./cte.ts";

export interface RequiredRow {
  schema: string;
  table: string;
  source: SelectStmt;
}

type Scope = ReadonlyMap<string, RequiredRow>;

// A filter can remove input rows. Aggregates and set operations can produce a
// result with no input rows, so only simple projections preserve this implication.
function projectedRow(query: SelectStmt, scope: Scope): RequiredRow | undefined {
  const { whereClause: _, ...shape } = query;
  const from = query.fromClause?.[0];
  if (!isPlainSelect(shape) || query.fromClause?.length !== 1 || !from || !("RangeVar" in from))
    return undefined;
  for (const target of query.targetList ?? []) {
    const value = "ResTarget" in target ? target.ResTarget.val : undefined;
    if (!value || !("ColumnRef" in value || "A_Const" in value)) return undefined;
  }
  const rel = from.RangeVar;
  if (rel.catalogname || !rel.relname || rel.alias?.colnames) return undefined;
  return rel.schemaname
    ? { schema: rel.schemaname, table: rel.relname, source: query }
    : scope.get(rel.relname);
}

function neverTrue(n: SqlNode) {
  return (
    "A_Const" in n &&
    (n.A_Const.isnull || (!!n.A_Const.boolval && n.A_Const.boolval.boolval !== true))
  );
}

export function requiredRow(stmt: SelectStmt): RequiredRow | undefined {
  let budget = 256;
  function select(
    query: SelectStmt,
    outer: Scope,
    depth: number,
    exists: boolean,
  ): RequiredRow | undefined {
    if (depth > 24 || --budget < 0 || query.withClause?.recursive) return undefined;
    const scope = new Map(outer);
    for (const item of query.withClause?.ctes ?? []) {
      if (!("CommonTableExpr" in item) || --budget < 0) return undefined;
      const { ctename, ctequery, cterecursive } = item.CommonTableExpr;
      if (!ctename || !ctequery || !("SelectStmt" in ctequery) || cterecursive) return undefined;
      const row = select(ctequery.SelectStmt, scope, depth + 1, true);
      if (row) scope.set(ctename, row);
      else scope.delete(ctename);
    }
    if (exists) return projectedRow(query, scope);
    const target = query.targetList?.[0];
    if (
      !isPlainSelect(query) ||
      query.fromClause ||
      query.targetList?.length !== 1 ||
      !target ||
      !("ResTarget" in target)
    )
      return undefined;
    return expression(target.ResTarget.val, scope, depth + 1);
  }
  function expression(
    n: SqlNode | undefined,
    scope: Scope,
    depth: number,
  ): RequiredRow | undefined {
    if (!n || depth > 24 || --budget < 0) return undefined;
    if ("SubLink" in n) {
      const { subselect, subLinkType } = n.SubLink;
      if (
        !subselect ||
        !("SelectStmt" in subselect) ||
        (subLinkType !== "EXISTS_SUBLINK" && subLinkType !== "EXPR_SUBLINK")
      )
        return undefined;
      return select(subselect.SelectStmt, scope, depth + 1, subLinkType === "EXISTS_SUBLINK");
    }
    const arms: SqlNode[] = [];
    if ("BoolExpr" in n) {
      const { boolop, args } = n.BoolExpr;
      if (boolop === "AND_EXPR") {
        for (const arg of args ?? []) {
          const row = expression(arg, scope, depth + 1);
          if (row) return row;
        }
        return undefined;
      }
      if (boolop !== "OR_EXPR" || !args) return undefined;
      arms.push(...args);
    } else if ("CaseExpr" in n) {
      for (const arm of n.CaseExpr.args ?? []) {
        if (!("CaseWhen" in arm) || !arm.CaseWhen.result) return undefined;
        arms.push(arm.CaseWhen.result);
      }
      if (n.CaseExpr.defresult) arms.push(n.CaseExpr.defresult);
    } else return undefined;
    // Keep the same CTE binding in every admitting branch. Distinct scans of
    // the same table can enforce different conditions.
    let common: RequiredRow | undefined;
    for (const arm of arms) {
      if (neverTrue(arm)) continue;
      const row = expression(arm, scope, depth + 1);
      if (!row || (common && common !== row)) return undefined;
      common = row;
    }
    return common;
  }
  return select(stmt, new Map(), 0, false);
}
