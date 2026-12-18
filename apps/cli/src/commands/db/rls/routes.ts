import type { Inventory } from "./catalog.ts";
import type { CheckResult } from "./analyze.ts";
import { field, value, parseTree, type Node } from "./policy.ts";

type Route = Inventory["routes"][number];

function projection(query: Node | undefined, role: string, db: Inventory) {
  if (
    query?.tag !== "QUERY" ||
    value(query, "commandType") !== "1" ||
    query.fields.get(":rtable")?.length !== 1 ||
    value(query, "hasAggs") !== "false" ||
    value(query, "hasTargetSRFs") !== "false" ||
    value(query, "hasSubLinks") !== "false" ||
    [
      "cteList",
      "setOperations",
      "limitOffset",
      "limitCount",
      "havingQual",
      "groupClause",
      "groupingSets",
      "windowClause",
      "sortClause",
      "distinctClause",
      "rowMarks",
    ].some((k) => value(query, k) !== "<>")
  )
    return undefined;
  const source = field(query, "rtable"),
    from = field(query, "jointree");
  if (
    value(source, "rtekind") !== "0" ||
    value(source, "tablesample") !== "<>" ||
    value(field(from, "fromlist"), "rtindex") !== "1" ||
    value(field(query, "rteperminfos"), "requiredPerms") !== "2"
  )
    return undefined;
  const t = db.tables.find(
    (row) => row.role === role && String(row.oid) === value(source, "relid"),
  );
  if (!t || t.kind !== "r" || t.rewrite) return undefined;
  const column = (n: Node | undefined) =>
    n?.tag === "VAR" && value(n, "varlevelsup") === "0" && value(n, "varno") === "1"
      ? t.columns.find(
          (c) => String(c.num) === value(n, "varattno") && String(c.type) === value(n, "vartype"),
        )
      : undefined;
  const filter = field(from, "quals");
  const flag = column(filter);
  if (filter?.tag !== "<>" && flag?.type !== 16) return undefined;
  const targets = query.fields.get(":targetList") ?? [];
  const columns = targets.map((target) => column(field(target, "expr")));
  if (!columns.length || !columns.every((c) => c !== undefined)) return undefined;
  return { table: t, columns: columns.map((c) => c.name), filter: flag?.name ?? null };
}

export function inspectRoute(
  route: Route,
  db: Inventory,
  results: readonly CheckResult[],
  required: boolean,
  selectOnly: boolean,
) {
  const { statement, ...metadata } = route;
  const actor = ["owner_view", "security_definer"].includes(route.kind) ? route.owner : route.role;
  const base = {
    ...metadata,
    policy_role: actor,
    current_user: route.kind === "security_definer" ? actor : route.role,
  };
  if (!required) return { ...base, status: "unchecked", code: "inventory_only" };
  const unknown = (code: string) => ({ ...base, status: "unknown", code });
  if (db.version < 170000 || db.version >= 180000) return unknown("unsupported_postgres");
  if (route.writable && !selectOnly) return unknown("view_writes");
  if (!route.readable || !statement) return unknown("unsupported_route");
  const view = route.kind === "invoker_view" || route.kind === "owner_view";
  const body = view ? statement.slice(1, -1) : statement.slice(2, -2);
  const path = projection(parseTree(body), route.role, db);
  if (!path) return unknown("unsupported_projection");
  const t = path.table;
  const linked = {
    ...base,
    source: { schema: t.schema, table: t.table, columns: path.columns, filter: path.filter },
  };
  if (actor !== route.role)
    return { ...linked, status: "unknown", code: "different_execution_role" };
  const limit = results.find(
    (r) =>
      r.key.schema === t.schema &&
      r.key.table === t.table &&
      r.key.role === route.role &&
      r.key.operation === "select",
  );
  if (!limit || limit.code === "no_grant")
    return { ...linked, status: "unknown", code: "missing_base_check" };
  return { ...linked, status: limit.status, code: "base_read_limit", base_code: limit.code };
}
