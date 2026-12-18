import type { Node as SqlNode, SelectStmt } from "@libpg-query/parser";
import { sqlName } from "./binding.ts";
import type { LookupRelation } from "./catalog.ts";
import { isPlainSelect } from "./cte.ts";

export interface SubjectMap {
  schema: string;
  table: string;
  key: string;
  subject: string;
  type: number;
}
const fingerprint = (n: SqlNode) => JSON.stringify(n, (k, v) => (k === "location" ? undefined : v));

export function subjectExpressions(parser: typeof import("@libpg-query/parser")) {
  const result = new Map<string, number>();
  const json = "current_setting('request.jwt.claims', true)";
  for (const setting of [json, `nullif(${json},'')`]) {
    const sub = `coalesce(nullif(current_setting('request.jwt.claim.sub',true),''), ${setting}::jsonb ->> 'sub')`;
    for (const expr of [sub, `(${sub})::uuid`]) {
      const root = parser.parseSync(`select ${expr}`).stmts?.[0]?.stmt;
      const t = root && "SelectStmt" in root ? root.SelectStmt.targetList?.[0] : undefined;
      if (t && "ResTarget" in t && t.ResTarget.val)
        result.set(fingerprint(t.ResTarget.val), expr === sub ? 25 : 2950);
    }
  }
  return result;
}

function branch(n: SqlNode, subjects: ReadonlyMap<string, number>): SubjectMap | undefined {
  if (!("SubLink" in n) || n.SubLink.subLinkType !== "EXPR_SUBLINK") return undefined;
  const query = n.SubLink.subselect;
  if (!query || !("SelectStmt" in query)) return undefined;
  const { whereClause, ...q } = query.SelectStmt;
  const item = q.fromClause?.[0];
  const target = q.targetList?.[0];
  if (
    !isPlainSelect(q) ||
    q.withClause ||
    q.fromClause?.length !== 1 ||
    q.targetList?.length !== 1 ||
    !target ||
    !("ResTarget" in target) ||
    !item ||
    !("RangeVar" in item) ||
    !whereClause ||
    !("A_Expr" in whereClause)
  )
    return undefined;
  const r = item.RangeVar;
  if (r.catalogname || !r.relname || !r.inh || r.alias?.colnames) return undefined;
  const col = (val: SqlNode | undefined) => {
    if (!val || !("ColumnRef" in val)) return undefined;
    const fields = val.ColumnRef.fields;
    if (
      !fields ||
      !(
        fields.length === 1 ||
        (fields.length === 2 && sqlName(fields[0]) === (r.alias?.aliasname ?? r.relname))
      )
    )
      return undefined;
    return sqlName(fields.at(-1));
  };
  const key = col(target.ResTarget.val);
  const op = whereClause.A_Expr;
  if (
    !key ||
    op.kind !== "AEXPR_OP" ||
    op.name?.length !== 1 ||
    sqlName(op.name[0]) !== "=" ||
    !op.lexpr ||
    !op.rexpr
  )
    return undefined;
  const left = col(op.lexpr);
  const subject = left ?? col(op.rexpr);
  const type = subjects.get(fingerprint(left ? op.rexpr : op.lexpr));
  return subject && type
    ? { schema: r.schemaname ?? "", table: r.relname, key, subject, type }
    : undefined;
}

// The branch selector need not be modeled when every possible result requires a subject match.
export function subjectBranches(stmt: SelectStmt, subjects: ReadonlyMap<string, number>) {
  const target = stmt.targetList?.[0];
  if (
    !isPlainSelect(stmt) ||
    stmt.fromClause ||
    stmt.withClause ||
    stmt.targetList?.length !== 1 ||
    !target ||
    !("ResTarget" in target)
  )
    return undefined;
  const value = target.ResTarget.val;
  if (!value) return undefined;
  const results: SqlNode[] = [];
  if ("CaseExpr" in value) {
    for (const arm of value.CaseExpr.args ?? []) {
      if (!("CaseWhen" in arm) || !arm.CaseWhen.result) return undefined;
      results.push(arm.CaseWhen.result);
    }
    if (value.CaseExpr.defresult) results.push(value.CaseExpr.defresult);
  } else results.push(value);
  if (!results.length || results.length > 8) return undefined;
  const maps = results.map((n) => branch(n, subjects));
  return maps.every((m) => m !== undefined) ? maps : undefined;
}

export function resolveSubjects(
  branches: readonly SubjectMap[],
  relations: readonly LookupRelation[],
) {
  const resolved: SubjectMap[] = [];
  for (const m of branches) {
    const rel = relations.find((r) => r.relation === m.table && r.requestedSchema === m.schema);
    if (
      !rel ||
      !rel.columns.some((c) => c.name === m.key && c.type === 20) ||
      !rel.columns.some((c) => c.name === m.subject && c.type === m.type && c.deterministic)
    )
      return undefined;
    resolved.push({ ...m, schema: rel.schema });
  }
  return resolved;
}
