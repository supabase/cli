import type { Table, Inventory, Operation } from "./catalog.ts";
import { helperMembership } from "./helpers.ts";
import { Effect } from "effect";
import { problem, qualifiedName, type Source } from "./intent.ts";
import {
  parseTree,
  field,
  value,
  identity,
  policyGate,
  policyPhases,
  policyTerms,
  type Node,
} from "./policy.ts";

export const bindRelationship = Effect.fnUntraced(function* (
  source: Source,
  outer: Table,
  db: Inventory,
  supabase: boolean,
  operation: Operation,
) {
  const spec = source.relationship;
  const invalid = () => ({
    ...problem(
      "invalid_relationship",
      "Check the relationship tables, matching uuid, integer or bigint keys, caller column and optional Boolean flag.",
    ),
    path: source.path,
    line: source.line,
  });
  if (!spec) return yield* Effect.fail(invalid());
  const lookup = (name: string) => {
    const target = qualifiedName(name);
    return db.tables.find(
      (t) => t.role === outer.role && t.schema === target?.schema && t.table === target.table,
    );
  };
  const col = (table: Table | undefined, name: string, type: number | undefined) =>
    table?.columns.find((c) => c.name === name && c.type === type);
  const keyColumn = (table: Table | undefined, name: string) =>
    table?.columns.find((c) => c.name === name && [23, 20, 2950].includes(c.type));
  const inner = lookup(spec.table);
  const via = spec.via ? lookup(spec.via.table) : undefined;
  const outerKey = keyColumn(outer, spec.outer);
  const key = keyColumn(inner, spec.key);
  const subject = col(inner, spec.subject, supabase ? 2950 : 19);
  const active = spec.active ? col(inner, spec.active, 16) : undefined;
  const id = spec.via ? col(via, spec.via.id, outerKey?.type) : undefined;
  const target = spec.via ? col(via, spec.via.key, key?.type) : undefined;
  if (
    !inner ||
    !outerKey ||
    !key ||
    (!spec.via && outerKey.type !== key.type) ||
    !subject ||
    (spec.active && !active) ||
    (spec.via && (!via || !id || !target)) ||
    inner === outer ||
    via === outer ||
    via === inner ||
    source.columns?.some((name) => !outer.columns.some((c) => c.name === name))
  )
    return yield* Effect.fail(invalid());
  const uid = supabase ? db.uid : null;
  const dependencies = [inner, ...(via ? [via] : [])].map((t) => ({
    schema: t.schema,
    table: t.table,
    role: t.role,
    rls: t.enabled && !t.bypass && (!t.owner || t.forced),
    writes: [
      ...(t.insert || t.columns.some((c) => c.insert) ? ["insert"] : []),
      ...(t.update || t.columns.some((c) => c.update) ? ["update"] : []),
      ...(t.delete ? ["delete"] : []),
      ...(t.truncate ? ["truncate"] : []),
    ],
  }));
  const supported =
    (!supabase || (uid !== null && outer.canCallUid)) &&
    [key, subject, active, id, target].every((c) => !c || c.select) &&
    [inner, ...(via ? [via] : [])].every(
      (t) =>
        t.kind === "r" &&
        !t.rewrite &&
        t.usage &&
        (!t.enabled ||
          t.bypass ||
          (t.owner && !t.forced) ||
          !!policyGate(t, "select", "using", uid)),
    );
  const keyOperator = (type: number) => (type === 23 ? "96" : type === 20 ? "410" : "2972");
  const matches = (node: Node | undefined): boolean => {
    if (node?.tag === "BOOLEANTEST" && value(node, "booltesttype") === "0")
      node = field(node, "arg");
    if (node?.tag === "BOOLEXPR") {
      const args = node.fields.get(":args") ?? [];
      if (value(node, "boolop") === "and") return args.some(matches);
      if (value(node, "boolop") === "or") return args.length > 0 && args.every(matches);
    }
    if (node?.tag === "FUNCEXPR") {
      const oid = Number(value(node, "funcid"));
      const plan = outer.helpers?.get(oid);
      const args = node.fields.get(":args");
      const arg = args?.[0];
      return (
        !!plan &&
        outer.policies.some((p) => p.helpers.some((h) => h.oid === oid && h.source)) &&
        args?.length === (supabase ? 2 : 1) &&
        arg?.tag === "VAR" &&
        value(arg, "varno") === "1" &&
        value(arg, "varlevelsup") === "0" &&
        value(arg, "vartype") === String(outerKey.type) &&
        value(arg, "varattno") === String(outerKey.num) &&
        (!supabase || identity(args?.[1], uid, outer) === "subject") &&
        helperMembership(plan, inner, spec, via, outerKey.type, key.type, supabase)
      );
    }
    const query = field(node, "subselect");
    if (
      node?.tag !== "SUBLINK" ||
      value(node, "subLinkType") !== "0" ||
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
      ].some((k) => value(query, k) !== "<>")
    )
      return false;
    const tables = query.fields.get(":rtable") ?? [];
    const tree = field(query, "jointree");
    const from = field(tree, "fromlist");
    const links = tree?.fields.get(":fromlist");
    const relation = (n: Node | undefined, t: Table) =>
      value(n, "rtekind") === "0" &&
      value(n, "relid") === String(t.oid) &&
      value(n, "tablesample") === "<>";
    const join = from?.tag === "JOINEXPR";
    if (
      !relation(tables[via ? 1 : 0], inner) ||
      tables.length !== (via ? (join ? 3 : 2) : 1) ||
      links?.length !== (via && !join ? 2 : 1)
    )
      return false;
    if (via && !relation(tables[0], via)) return false;
    const ref = (n: Node | undefined, index: number) =>
      n?.tag === "RANGETBLREF" && value(n, "rtindex") === String(index);
    if (
      join
        ? !via ||
          value(from, "jointype") !== "0" ||
          !ref(field(from, "larg"), 1) ||
          !ref(field(from, "rarg"), 2)
        : !ref(from, 1) || (via && !ref(links?.[1], 2))
    )
      return false;
    function terms(n: Node | undefined): Node[] {
      if (!n) return [];
      return n.tag === "BOOLEXPR" && value(n, "boolop") === "and"
        ? (n.fields.get(":args") ?? []).flatMap(terms)
        : [n];
    }
    const conditions = [
      ...terms(field(tree, "quals")),
      ...(join ? terms(field(from, "quals")) : []),
    ];
    const variable = (n: Node | undefined, idx: number, num: number, level = 0) =>
      n?.tag === "VAR" &&
      value(n, "varlevelsup") === String(level) &&
      value(n, "varno") === String(idx) &&
      value(n, "varattno") === String(num);
    const pair = (op: string, test: (a: Node | undefined, b: Node | undefined) => boolean) =>
      conditions.some((n) => {
        const args = n.fields.get(":args");
        return (
          n.tag === "OPEXPR" &&
          value(n, "opno") === op &&
          args?.length === 2 &&
          (test(args[0], args[1]) || test(args[1], args[0]))
        );
      });
    const idx = via ? 2 : 1;
    return (
      conditions.length === 2 + Number(!!via) + Number(!!active) &&
      pair(
        keyOperator(outerKey.type),
        (a, b) => variable(a, 1, id?.num ?? key.num) && variable(b, 1, outerKey.num, 1),
      ) &&
      (!target ||
        pair(
          keyOperator(key.type),
          (a, b) => variable(a, 1, target.num) && variable(b, 2, key.num),
        )) &&
      pair(
        supabase ? "2972" : "93",
        (a, b) =>
          variable(a, idx, subject.num) &&
          identity(b, uid, outer) === (supabase ? "subject" : "role"),
      ) &&
      (!active ||
        conditions.some(
          (n) =>
            variable(n, idx, active.num) ||
            (n.tag === "BOOLEANTEST" &&
              value(n, "booltesttype") === "0" &&
              variable(field(n, "arg"), idx, active.num)),
        ))
    );
  };
  const phases = policyPhases(operation).map((phase) => {
    const terms = policyTerms(outer, operation, phase);
    if (!terms) return { phase, closed: false, required: false, policies: [], unavailable: true };
    const permissive = terms.filter(({ policy }) => policy.permissive);
    const matched = terms.filter(({ source }) => matches(parseTree(source)));
    return {
      phase,
      closed: permissive.length === 0,
      required:
        matched.some(({ policy }) => !policy.permissive) ||
        (permissive.length > 0 && permissive.every((p) => matched.includes(p))),
      policies: matched.map(({ policy }) => policy.name),
    };
  });
  return {
    dependencies,
    phases,
    supported: supported && phases.every((p) => !("unavailable" in p && p.unavailable)),
    required: phases.every((p) => p.required),
    closed: phases.some((p) => p.closed),
  };
});
