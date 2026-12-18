import type { Column, Table } from "./catalog.ts";
import { field, value, type Node } from "./policy.ts";

const empty = (node: Node | undefined, name: string) => value(node, name) === "<>";
const list = (node: Node | undefined, name: string) => node?.fields.get(`:${name}`) ?? [];

export function keyOrigin(
  node: Node | undefined,
  table: Table,
  lookups: ReadonlySet<number>,
): Column | undefined {
  const column = (n: Node | undefined, level = 0): Column | undefined => {
    if (n?.tag !== "VAR" || value(n, "varno") !== "1" || value(n, "varlevelsup") !== String(level))
      return undefined;
    const type = Number(value(n, "vartype"));
    if (![20, 23, 2950, 25].includes(type)) return undefined;
    return table.columns.find((c) => String(c.num) === value(n, "varattno") && c.type === type);
  };
  const correlated = (n: Node | undefined): Column | undefined => {
    const query = field(n, "subselect");
    if (
      n?.tag !== "SUBLINK" ||
      value(n, "subLinkType") !== "4" ||
      query?.tag !== "QUERY" ||
      value(query, "commandType") !== "1" ||
      value(query, "hasAggs") !== "false" ||
      value(query, "hasTargetSRFs") !== "false" ||
      [
        "cteList",
        "setOperations",
        "groupClause",
        "havingQual",
        "groupingSets",
        "limitOffset",
        "limitCount",
        "rowMarks",
        "windowClause",
        "distinctClause",
        "sortClause",
      ].some((k) => !empty(query, k))
    )
      return undefined;
    const rtable = list(query, "rtable");
    const rte = rtable[0];
    const from = field(field(query, "jointree"), "fromlist");
    if (
      rtable.length !== 1 ||
      value(rte, "rtekind") !== "0" ||
      !empty(rte, "tablesample") ||
      from?.tag !== "RANGETBLREF" ||
      value(from, "rtindex") !== "1" ||
      list(field(query, "jointree"), "fromlist").length !== 1 ||
      list(query, "targetList").length !== 1
    )
      return undefined;
    const quals = field(field(query, "jointree"), "quals");
    const args = list(quals, "args");
    if (
      quals?.tag !== "OPEXPR" ||
      !["410", "96", "98", "2972"].includes(value(quals, "opno") ?? "") ||
      args.length !== 2
    )
      return undefined;
    const match = (inner: Node | undefined, outer: Node | undefined) =>
      inner?.tag === "VAR" &&
      value(inner, "varlevelsup") === "0" &&
      value(inner, "varno") === "1" &&
      outer?.tag === "VAR" &&
      value(outer, "varlevelsup") === "1" &&
      value(outer, "varno") === "1" &&
      value(inner, "vartype") === value(outer, "vartype") &&
      ["20", "23", "25", "2950"].includes(value(inner, "vartype") ?? "");
    const inner = match(args[0], args[1]) ? args[0] : match(args[1], args[0]) ? args[1] : undefined;
    const outer = inner === args[0] ? args[1] : args[0];
    const origin = column(outer, 1);
    if (!inner || !origin) return undefined;
    const expr = field(list(query, "targetList")[0], "expr");
    if (
      expr?.tag === "VAR" &&
      value(expr, "varno") === "1" &&
      value(expr, "varlevelsup") === "0" &&
      Number(value(expr, "varattno")) > 0 &&
      ["20", "23", "25", "2950"].includes(value(expr, "vartype") ?? "")
    )
      return origin;
    const coalesceArgs = list(expr, "args");
    if (expr?.tag !== "COALESCEEXPR" || coalesceArgs.length !== 2) return undefined;
    const cast = coalesceArgs[0];
    const extract = field(cast, "arg");
    const extractArgs = list(extract, "args");
    if (
      coalesceArgs[1]?.tag !== "VAR" ||
      value(coalesceArgs[1], "varno") !== "1" ||
      value(coalesceArgs[1], "varlevelsup") !== "0" ||
      value(coalesceArgs[1], "vartype") !== "20" ||
      value(expr, "coalescetype") !== "20" ||
      cast?.tag !== "COERCEVIAIO" ||
      value(cast, "resulttype") !== "20" ||
      extract?.tag !== "OPEXPR" ||
      value(extract, "opno") !== "3477" ||
      extractArgs.length !== 2 ||
      extractArgs[0]?.tag !== "VAR" ||
      value(extractArgs[0], "varno") !== "1" ||
      value(extractArgs[0], "varlevelsup") !== "0" ||
      value(extractArgs[0], "vartype") !== "3802" ||
      extractArgs[1]?.tag !== "CONST" ||
      value(extractArgs[1], "consttype") !== "25"
    )
      return undefined;
    return origin;
  };
  const resolve = (n: Node | undefined, depth: number): Column | undefined => {
    if (depth > 1 || !n) return undefined;
    const direct = column(n);
    if (direct) return direct;
    if (n.tag === "FUNCEXPR" && value(n, "funcresulttype") === "20") {
      const id = Number(value(n, "funcid"));
      const args = list(n, "args");
      if (
        lookups.has(id) &&
        args.length === 1 &&
        (args[0]?.tag === "SUBLINK" ||
          (args[0]?.tag === "VAR" && value(args[0], "vartype") === "20"))
      )
        return resolve(args[0], depth + 1);
      return undefined;
    }
    return correlated(n);
  };
  return resolve(node, 0);
}
