import type { Node as SqlNode } from "@libpg-query/parser";
import { Effect } from "effect";
import type { Helper, HelperLookup, Table } from "./catalog.ts";
import type { Postgres } from "./postgres.ts";
import { field, value, type Node } from "./policy.ts";
import { isPlainSelect } from "./cte.ts";
import { parameter, sqlName } from "./binding.ts";

export interface DefinerProof {
  schema: string;
  table: string;
  key: string;
  subject: string;
  index: number;
  type: number;
  unqualified: boolean;
}

const systemColumns = new Set(["ctid", "tableoid", "xmin", "xmax", "cmin", "cmax"]);
const sqlTypes = new Map([
  [2950, "uuid"],
  [20, "bigint"],
  [23, "integer"],
  [25, "text"],
]);
const operators = new Map([
  [2950, "2972"],
  [23, "96"],
  [20, "410"],
  [25, "98"],
]);

function relation(query: import("@libpg-query/parser").SelectStmt, helper: Helper) {
  const from = query.fromClause?.[0];
  if (query.fromClause?.length !== 1 || !from || !("RangeVar" in from)) return undefined;
  const ref = from.RangeVar;
  if (ref.catalogname || !ref.relname || ref.alias?.colnames || !ref.inh) return undefined;
  if (!ref.schemaname && !helper.definerPublicPath) return undefined;
  return {
    schema: ref.schemaname ?? "public",
    table: ref.relname,
    alias: ref.alias?.aliasname ?? ref.relname,
    unqualified: !ref.schemaname,
  };
}

function column(node: SqlNode | undefined, alias: string) {
  if (!node || !("ColumnRef" in node)) return undefined;
  const fields = node.ColumnRef.fields;
  if (!fields || !(fields.length === 1 || (fields.length === 2 && sqlName(fields[0]) === alias)))
    return undefined;
  const name = sqlName(fields.at(-1));
  return name && !systemColumns.has(name) ? name : undefined;
}

function uid(node: SqlNode | undefined) {
  if (!node || !("FuncCall" in node)) return false;
  const call = node.FuncCall;
  return (
    call.funcname?.length === 2 &&
    sqlName(call.funcname[0]) === "auth" &&
    sqlName(call.funcname[1]) === "uid" &&
    !call.args?.length &&
    !call.agg_star &&
    !call.over
  );
}

function match(node: SqlNode, alias: string, helper: Helper) {
  if (
    !("A_Expr" in node) ||
    node.A_Expr.kind !== "AEXPR_OP" ||
    node.A_Expr.name?.length !== 1 ||
    sqlName(node.A_Expr.name[0]) !== "="
  )
    return undefined;
  const { lexpr, rexpr } = node.A_Expr;
  for (const [left, right] of [
    [lexpr, rexpr],
    [rexpr, lexpr],
  ]) {
    const name = column(left, alias);
    if (!name || !right) continue;
    if (uid(right)) return { kind: "subject" as const, name };
    const index = parameter(right, helper);
    if (index >= 0 && sqlTypes.has(helper.arguments[index] ?? 0)) {
      const parameterName = "ColumnRef" in right ? helper.names[index] : undefined;
      return { kind: "key" as const, name, index, parameterName };
    }
  }
  return undefined;
}

function proof(source: string, helper: Helper, parser: typeof import("@libpg-query/parser")) {
  let parsed;
  try {
    parsed = parser.parseSync(source);
  } catch {
    return undefined;
  }
  const root = parsed.stmts?.length === 1 ? parsed.stmts[0]?.stmt : undefined;
  if (!root || !("SelectStmt" in root)) return undefined;
  const outer = root.SelectStmt;
  const target = outer.targetList?.[0];
  if (
    !isPlainSelect(outer) ||
    outer.withClause ||
    outer.fromClause?.length ||
    outer.targetList?.length !== 1 ||
    !target ||
    !("ResTarget" in target) ||
    !target.ResTarget.val ||
    !("SubLink" in target.ResTarget.val) ||
    target.ResTarget.val.SubLink.subLinkType !== "EXISTS_SUBLINK"
  )
    return undefined;
  const nested = target.ResTarget.val.SubLink.subselect;
  if (!nested || !("SelectStmt" in nested)) return undefined;
  const query = nested.SelectStmt;
  const rel = relation(query, helper);
  const item = query.targetList?.[0];
  if (
    !rel ||
    !isPlainSelect({ ...query, whereClause: undefined }) ||
    query.withClause ||
    query.targetList?.length !== 1 ||
    !item ||
    !("ResTarget" in item) ||
    !item.ResTarget.val ||
    !("A_Const" in item.ResTarget.val)
  )
    return undefined;
  const where = query.whereClause;
  const terms =
    where && "BoolExpr" in where && where.BoolExpr.boolop === "AND_EXPR"
      ? where.BoolExpr.args
      : undefined;
  if (!terms?.length) return undefined;
  const matches = terms.flatMap((term) => {
    const found = match(term, rel.alias, helper);
    return found ? [found] : [];
  });
  const subject = matches.find((entry) => entry.kind === "subject");
  const key = matches.find((entry) => entry.kind === "key");
  if (!subject || !key || subject.name === key.name) return undefined;
  const parameterName = key.parameterName;
  const type = helper.arguments[key.index];
  if (
    (parameterName !== undefined &&
      (parameterName === rel.alias || systemColumns.has(parameterName))) ||
    type === undefined
  )
    return undefined;
  return {
    ...rel,
    subject: subject.name,
    key: key.name,
    index: key.index,
    type,
    parameterName,
  };
}

function validRewrite(tree: Node | undefined, keyType: number) {
  if (!tree || tree.tag !== "QUERY" || value(tree, "commandType") !== "1") return false;
  const targets = tree.fields.get(":targetList");
  if (targets?.length !== 2) return false;
  return targets.every((entry, index) => {
    const expr = field(entry, "expr");
    const args = expr?.fields.get(":args") ?? [];
    const left = args[0];
    const right = args[1];
    const attno = index + 1;
    return (
      expr?.tag === "OPEXPR" &&
      value(expr, "opno") === operators.get(index === 0 ? 2950 : keyType) &&
      args.length === 2 &&
      left?.tag === "VAR" &&
      value(left, "varno") === "1" &&
      value(left, "varattno") === String(attno) &&
      value(left, "vartype") === String(index === 0 ? 2950 : keyType) &&
      right?.tag === "PARAM" &&
      value(right, "paramid") === String(attno) &&
      value(right, "paramtype") === String(index === 0 ? 2950 : keyType)
    );
  });
}

export const prepareDefiners = Effect.fn("DbRls.prepareDefiners")(function* (
  tables: readonly Table[],
  load: HelperLookup,
  parser: typeof import("@libpg-query/parser"),
  pg?: Postgres,
) {
  const proofs = new Map<string, Map<number, DefinerProof>>();
  const candidates = new Map<string, { role: string; helper: Helper }>();
  for (const table of tables)
    for (const policy of table.policies)
      for (const helper of policy.helpers)
        if (helper.definerSource)
          candidates.set(JSON.stringify([table.role, helper.oid]), { role: table.role, helper });
  if (!candidates.size || !pg) return proofs;
  const parsed = new Map<number, ReturnType<typeof proof>>();
  const requests = new Map<string, { schema: string; relation: string }>();
  for (const { helper } of candidates.values())
    if (!parsed.has(helper.oid)) {
      const result = proof(helper.definerSource ?? "", helper, parser);
      parsed.set(helper.oid, result);
      if (result)
        requests.set(JSON.stringify([result.schema, result.table]), {
          schema: result.schema,
          relation: result.table,
        });
    }
  if (!requests.size || requests.size > 256) return proofs;
  const bindings = yield* load([], [], [...requests.values()]);
  for (const { role, helper } of candidates.values()) {
    const initial = parsed.get(helper.oid);
    if (!initial) continue;
    const rel = bindings.relations.find(
      (candidate) => candidate.schema === initial.schema && candidate.relation === initial.table,
    );
    if (
      !rel?.ordinary ||
      (initial.unqualified && (!helper.definerPublicPath || !rel.publicUnshadowed))
    )
      continue;
    if (initial.parameterName && rel.columns.some((item) => item.name === initial.parameterName))
      continue;
    const subject = rel.columns.find((item) => item.name === initial.subject);
    const key = rel.columns.find((item) => item.name === initial.key);
    const type = key?.type;
    if (
      !subject ||
      subject.type !== 2950 ||
      !key ||
      !type ||
      type !== helper.arguments[initial.index] ||
      !sqlTypes.has(type) ||
      (type === 25 && !key.deterministic)
    )
      continue;
    const keySqlType = sqlTypes.get(type);
    const tree = yield* pg.rewrite(
      `SELECT a = $1::uuid, b = $2::${keySqlType} FROM (SELECT NULL::uuid AS a, NULL::${keySqlType} AS b) AS t`,
    );
    if (!validRewrite(tree, type)) continue;
    const roleProofs = proofs.get(role) ?? new Map<number, DefinerProof>();
    proofs.set(role, roleProofs);
    roleProofs.set(helper.oid, initial);
  }
  return proofs;
});
