import type { Node as SqlNode, SelectStmt } from "@libpg-query/parser";
import { parameter, sqlName } from "./binding.ts";
import type { Helper } from "./catalog.ts";

export function isPlainSelect(stmt: SelectStmt | undefined) {
  return (
    !!stmt &&
    stmt.op === "SETOP_NONE" &&
    !stmt.intoClause &&
    !stmt.distinctClause &&
    !stmt.whereClause &&
    !stmt.groupClause &&
    !stmt.havingClause &&
    !stmt.windowClause &&
    !stmt.valuesLists &&
    !stmt.sortClause &&
    !stmt.limitOffset &&
    !stmt.limitCount &&
    !stmt.lockingClause &&
    !stmt.larg &&
    !stmt.rarg
  );
}

// Each projection has one input row and one output row. Substitute only already-bound
// arguments so a name introduced by a later CTE cannot capture an earlier reference.
export function inlineCte(stmt: SelectStmt, helper: Helper): SqlNode | undefined {
  const ctes = stmt.withClause?.ctes;
  if (helper.language !== "sql" || !ctes?.length || ctes.length > 8 || stmt.withClause?.recursive)
    return undefined;
  let previous: string | undefined;
  let columns = new Map<string, SqlNode>();
  let budget = 256;
  const seen = new Set<string>();
  for (let i = 0; i <= ctes.length; i++) {
    const raw = ctes[i];
    const cte = raw && "CommonTableExpr" in raw ? raw.CommonTableExpr : undefined;
    const query = cte?.ctequery;
    const select =
      i === ctes.length ? stmt : query && "SelectStmt" in query ? query.SelectStmt : undefined;
    if (
      !select ||
      !isPlainSelect(select) ||
      !select.targetList?.length ||
      (cte && select.withClause)
    )
      return undefined;
    const source = select.fromClause?.[0];
    const rel = source && "RangeVar" in source ? source.RangeVar : undefined;
    if (
      previous
        ? select.fromClause?.length !== 1 ||
          !rel ||
          rel.relname !== previous ||
          rel.schemaname ||
          rel.catalogname ||
          rel.alias?.colnames ||
          !rel.inh
        : !!select.fromClause
    )
      return undefined;
    const alias = rel?.alias?.aliasname ?? previous;
    const used = new Set<string>();
    function rewrite(n: SqlNode | undefined, depth = 0): SqlNode | undefined {
      if (!n || depth > 24 || --budget < 0) return undefined;
      const sub = (v: SqlNode | undefined) => rewrite(v, depth + 1);
      if ("ColumnRef" in n) {
        const fields = n.ColumnRef.fields;
        const name = sqlName(fields?.at(-1));
        if (
          !name ||
          !fields ||
          !(fields.length === 1 || (fields.length === 2 && alias && sqlName(fields[0]) === alias))
        )
          return undefined;
        const replacement = columns.get(name);
        if (replacement) {
          used.add(name);
          return replacement;
        }
        if (name === alias) return undefined;
        const arg = parameter(n, helper);
        return arg >= 0 ? { ParamRef: { number: arg + 1 } } : undefined;
      }
      if ("ParamRef" in n || "A_Const" in n) return n;
      if ("A_Expr" in n) {
        const { kind, name, lexpr, rexpr } = n.A_Expr;
        const left = sub(lexpr);
        if (
          !helper.fixed ||
          !helper.stable ||
          kind !== "AEXPR_OP" ||
          name?.length !== 1 ||
          !["=", "<>"].includes(sqlName(name[0]) ?? "") ||
          !left ||
          helper.arguments[parameter(left, helper)] !== 19 ||
          !rexpr ||
          !("SQLValueFunction" in rexpr) ||
          rexpr.SQLValueFunction.op !== "SVFOP_CURRENT_USER"
        )
          return undefined;
        return { A_Expr: { ...n.A_Expr, lexpr: left } };
      }
      if ("BoolExpr" in n || "CoalesceExpr" in n) {
        const args = ("BoolExpr" in n ? n.BoolExpr.args : n.CoalesceExpr.args)?.map(sub);
        if (!args?.length || !args.every((a) => a !== undefined)) return undefined;
        return "BoolExpr" in n
          ? { BoolExpr: { ...n.BoolExpr, args } }
          : { CoalesceExpr: { ...n.CoalesceExpr, args } };
      }
      if ("NullTest" in n || "BooleanTest" in n) {
        const arg = sub("NullTest" in n ? n.NullTest.arg : n.BooleanTest.arg);
        if (!arg) return undefined;
        return "NullTest" in n
          ? { NullTest: { ...n.NullTest, arg } }
          : { BooleanTest: { ...n.BooleanTest, arg } };
      }
      if ("CaseExpr" in n && !n.CaseExpr.arg) {
        const args: SqlNode[] = [];
        for (const arm of n.CaseExpr.args ?? []) {
          if (!("CaseWhen" in arm)) return undefined;
          const expr = sub(arm.CaseWhen.expr),
            result = sub(arm.CaseWhen.result);
          if (!expr || !result) return undefined;
          args.push({ CaseWhen: { expr, result } });
        }
        const defresult = sub(n.CaseExpr.defresult);
        if (n.CaseExpr.defresult && !defresult) return undefined;
        return { CaseExpr: { args, ...(defresult ? { defresult } : {}) } };
      }
      return undefined;
    }
    const next = new Map<string, SqlNode>();
    for (const target of select.targetList) {
      if (!("ResTarget" in target)) return undefined;
      const value = rewrite(target.ResTarget.val);
      if (!value) return undefined;
      if (!cte)
        return select.targetList.length === 1 && used.size === columns.size ? value : undefined;
      const name = target.ResTarget.name;
      if (!name || next.has(name)) return undefined;
      next.set(name, value);
    }
    if (
      used.size !== columns.size ||
      !cte?.ctename ||
      seen.has(cte.ctename) ||
      cte.aliascolnames ||
      cte.search_clause ||
      cte.cycle_clause
    )
      return undefined;
    seen.add(cte.ctename);
    previous = cte.ctename;
    columns = next;
  }
  return undefined;
}
