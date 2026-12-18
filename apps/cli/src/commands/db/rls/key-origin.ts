import type { Column, Table } from "./catalog.ts";
import { field, value, type Node } from "./policy.ts";

const empty = (node: Node | undefined, name: string) => value(node, name) === "<>";
const list = (node: Node | undefined, name: string) => node?.fields.get(`:${name}`) ?? [];

export function singleRelation(query: Node | undefined): Node | undefined {
  if (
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
    ].some((key) => !empty(query, key))
  )
    return undefined;
  const rtable = list(query, "rtable");
  const jointree = field(query, "jointree");
  const from = list(jointree, "fromlist");
  const relation = rtable[0];
  if (
    rtable.length !== 1 ||
    value(relation, "rtekind") !== "0" ||
    !empty(relation, "tablesample") ||
    from.length !== 1 ||
    from[0]?.tag !== "RANGETBLREF" ||
    value(from[0], "rtindex") !== "1"
  )
    return undefined;
  return relation;
}

export function correlatedOuterColumn(quals: Node | undefined, table: Table): Column | undefined {
  const branches =
    quals?.tag === "BOOLEXPR" && value(quals, "boolop") === "and"
      ? list(quals, "args")
      : [quals].filter((node): node is Node => node !== undefined);
  for (const expression of branches) {
    const column = correlationMatch(expression, table);
    if (column) return column;
  }
  return undefined;
}

function correlationMatch(expression: Node | undefined, table: Table): Column | undefined {
  if (
    expression?.tag !== "OPEXPR" ||
    !["96", "98", "410", "2972"].includes(value(expression, "opno") ?? "")
  )
    return undefined;
  const args = list(expression, "args");
  if (args.length !== 2) return undefined;
  for (const [inner, outer] of [
    [args[0], args[1]],
    [args[1], args[0]],
  ]) {
    if (
      inner?.tag === "VAR" &&
      value(inner, "varlevelsup") === "0" &&
      value(inner, "varno") === "1" &&
      Number(value(inner, "varattno")) > 0 &&
      outer?.tag === "VAR" &&
      value(outer, "varlevelsup") === "1" &&
      value(outer, "varno") === "1" &&
      value(inner, "vartype") === value(outer, "vartype")
    ) {
      const column = table.columns.find(
        (item) =>
          String(item.num) === value(outer, "varattno") &&
          item.type === Number(value(outer, "vartype")),
      );
      if (column) return column;
    }
  }
  return undefined;
}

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
    if (n?.tag !== "SUBLINK" || value(n, "subLinkType") !== "4" || !singleRelation(query))
      return undefined;
    if (list(query, "targetList").length !== 1) return undefined;
    const quals = field(field(query, "jointree"), "quals");
    const origin = correlationMatch(quals, table);
    if (!origin || ![20, 23, 25, 2950].includes(origin.type)) return undefined;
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
