import type { Node as SqlNode } from "@libpg-query/parser";
import { Effect } from "effect";
import type { Helper, HelperLookup, Table } from "./catalog.ts";

export interface HelperPlan {
  helper: Helper;
  expr: SqlNode;
  calls: Map<SqlNode, HelperPlan>;
  blocker?: string;
}

type Request = { role: string; schema: string; routine: string };
const key = ({ role, schema, routine }: Request) => JSON.stringify([role, schema, routine]);

export function sqlName(n: SqlNode | undefined) {
  return n && "String" in n ? n.String.sval : undefined;
}

export function parameter(n: SqlNode | undefined, h: Helper) {
  if (!n) return -1;
  if ("ParamRef" in n) return (n.ParamRef.number ?? 0) - 1;
  if ("ColumnRef" in n) {
    const fields = n.ColumnRef.fields;
    const name = sqlName(fields?.[0]);
    if (fields?.length === 1 && name) return h.names.indexOf(name);
  }
  return -1;
}

function routine(node: SqlNode, role: string): Request | undefined {
  if (!("FuncCall" in node)) return undefined;
  const call = node.FuncCall;
  if (
    call.funcformat !== "COERCE_EXPLICIT_CALL" ||
    call.agg_order ||
    call.agg_filter ||
    call.agg_within_group ||
    call.agg_distinct ||
    call.over ||
    call.agg_star ||
    call.func_variadic
  )
    return undefined;
  const parts = call.funcname;
  const schema = sqlName(parts?.[0]);
  const name = sqlName(parts?.[1]);
  return parts?.length === 2 && schema && name ? { role, schema, routine: name } : undefined;
}

// Visit arguments first. The enclosing call needs their bound result types.
function calls(expr: SqlNode) {
  const nodes: SqlNode[] = [];
  function visit(n: SqlNode | undefined, depth: number): void {
    if (!n || depth > 32) return;
    if ("FuncCall" in n) {
      for (const a of n.FuncCall.args ?? []) visit(a, depth + 1);
      nodes.push(n);
    } else if ("BoolExpr" in n) {
      for (const a of n.BoolExpr.args ?? []) visit(a, depth + 1);
    } else if ("BooleanTest" in n) visit(n.BooleanTest.arg, depth + 1);
    else if ("NullTest" in n) visit(n.NullTest.arg, depth + 1);
  }
  visit(expr, 0);
  return nodes;
}

// Resolve only the projected type here. Membership verification checks the full correlation.
function projectedType(n: SqlNode, tables: readonly Table[], role: string, helper: Helper) {
  if (!("SubLink" in n) || n.SubLink.subLinkType !== "EXPR_SUBLINK") return undefined;
  const q = n.SubLink.subselect;
  if (!q || !("SelectStmt" in q)) return undefined;
  const { fromClause, targetList } = q.SelectStmt;
  const first = fromClause?.[0];
  const target = targetList?.[0];
  if (
    fromClause?.length !== 1 ||
    targetList?.length !== 1 ||
    !first ||
    !("RangeVar" in first) ||
    !target ||
    !("ResTarget" in target)
  )
    return undefined;
  const rel = first.RangeVar;
  const val = target.ResTarget.val;
  if (!val || !("ColumnRef" in val) || rel.catalogname || !rel.schemaname || rel.alias?.colnames)
    return undefined;
  const fields = val.ColumnRef.fields;
  if (!fields || fields.length < 1 || fields.length > 2) return undefined;
  if (fields.length === 2 && sqlName(fields[0]) !== (rel.alias?.aliasname ?? rel.relname))
    return undefined;
  const name = sqlName(fields.at(-1));
  if (!name || (fields.length === 1 && helper.language !== "sql")) return undefined;
  const table = tables.find(
    (t) => t.role === role && t.schema === rel.schemaname && t.table === rel.relname,
  );
  return table?.columns.find((c) => c.name === name)?.type;
}

function match(
  plan: HelperPlan,
  node: SqlNode,
  candidates: readonly Helper[],
  tables: readonly Table[],
  role: string,
): Helper | string {
  if (!("FuncCall" in node)) return "helper_overload";
  const types = (node.FuncCall.args ?? []).map((n) => {
    const i = parameter(n, plan.helper);
    if (i >= 0) return plan.helper.arguments[i];
    if ("A_Const" in n && n.A_Const.boolval) return 16;
    if ("A_Const" in n && n.A_Const.isnull) return null;
    if ("BoolExpr" in n || "BooleanTest" in n || "NullTest" in n) return 16;
    return plan.calls.get(n)?.helper.returns ?? projectedType(n, tables, role, plan.helper);
  });
  if (types.includes(undefined)) return "helper_argument";
  if (candidates.some((h) => h.variadic)) return "helper_overload";
  const arity = candidates.filter(
    (h) => h.arguments.length >= types.length && h.arguments.length - h.defaults <= types.length,
  );
  // An untyped NULL can take a built-in type only when overload selection is unnecessary.
  if (types.includes(null) && arity.length !== 1) return "helper_overload";
  const exact = arity.filter((h) =>
    types.every((type, i) =>
      type === null
        ? [16, 19, 20, 23, 25, 2950].includes(h.arguments[i] ?? 0)
        : type === h.arguments[i],
    ),
  );
  const found = exact[0];
  if (!found || exact.length !== 1) return "helper_overload";
  if (found.arguments.length !== types.length) return "helper_defaults";
  if (found.reason) return found.reason;
  if (!found.source || found.returns !== 16) return "unresolved_body";
  return found;
}

function validate(
  plan: HelperPlan,
  active: Set<HelperPlan>,
  heights: Map<HelperPlan, number>,
): number {
  if (plan.blocker) return 0;
  if (active.has(plan)) {
    plan.blocker = "helper_cycle";
    return 0;
  }
  const known = heights.get(plan);
  if (known !== undefined) return known;
  active.add(plan);
  let height = 0;
  for (const child of plan.calls.values()) {
    height = Math.max(height, 1 + validate(child, active, heights));
    if (child.blocker) {
      plan.blocker = child.blocker;
      break;
    }
  }
  active.delete(plan);
  if (height > 8) plan.blocker = "helper_limit";
  heights.set(plan, height);
  return height;
}

export const bindHelpers = Effect.fn("DbRls.bindHelpers")(function* (
  tables: readonly Table[],
  load: HelperLookup,
  parse: (helper: Helper) => Effect.Effect<SqlNode | undefined>,
) {
  const roles = new Map<string, Map<number, HelperPlan>>();
  const expressions = new Map<number, SqlNode | undefined>();
  type Entry = { role: string; plan: HelperPlan; nodes: SqlNode[] };
  let pending: Entry[] = [];
  const add = Effect.fnUntraced(function* (role: string, helper: Helper) {
    const plans = roles.get(role) ?? new Map<number, HelperPlan>();
    roles.set(role, plans);
    const found = plans.get(helper.oid);
    if (found) return found;
    if (!expressions.has(helper.oid)) expressions.set(helper.oid, yield* parse(helper));
    const expr = expressions.get(helper.oid);
    if (!expr) return undefined;
    const plan: HelperPlan = { helper, expr, calls: new Map() };
    plans.set(helper.oid, plan);
    const nodes = calls(expr);
    if (nodes.length) pending.push({ role, plan, nodes });
    return plan;
  });
  for (const t of tables)
    for (const p of t.policies) for (const h of p.helpers) if (h.source) yield* add(t.role, h);
  const families = new Map<string, Helper[]>();
  let remaining = 256;
  for (let depth = 0; pending.length; depth++) {
    const batch = pending;
    pending = [];
    const requests = new Map<string, Request>();
    for (const { nodes, role } of batch)
      for (const node of nodes) {
        const request = routine(node, role);
        if (request && !families.has(key(request))) requests.set(key(request), request);
      }
    if (depth >= 8 || families.size + requests.size > 256) {
      for (const { plan } of batch) plan.blocker = "helper_limit";
      break;
    }
    if (requests.size) {
      const rows = yield* load([...requests.values()]);
      remaining -= rows.length;
      // A truncated family cannot establish uniqueness, even if a matching row was returned.
      if (remaining < 0) {
        for (const { plan } of batch) plan.blocker = "helper_limit";
        break;
      }
      for (const k of requests.keys()) families.set(k, []);
      for (const row of rows) families.get(key(row))?.push(row.helper);
    }
    for (const { role, plan, nodes } of batch) {
      for (const node of nodes) {
        const request = routine(node, role);
        const result = request
          ? match(plan, node, families.get(key(request)) ?? [], tables, role)
          : "helper_overload";
        if (typeof result === "string") {
          plan.blocker = result;
          break;
        }
        const child = yield* add(role, result);
        if (!child) {
          plan.blocker = "nested_body";
          break;
        }
        plan.calls.set(node, child);
      }
    }
  }
  const heights = new Map<HelperPlan, number>();
  for (const plans of roles.values())
    for (const plan of plans.values()) validate(plan, new Set(), heights);
  yield* Effect.annotateCurrentSpan({
    "rls.helper_count": expressions.size,
    "rls.routine_families": families.size,
  });
  return roles;
});
