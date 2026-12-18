import { helperCondition, helperRow, scalar } from "./helpers.ts";
import type { Table, Operation, Policy } from "./catalog.ts";
import { constant, negate, evidence, type Predicate } from "./predicate.ts";

export interface Node {
  tag: string;
  fields: Map<string, Node[]>;
}

// Decode PostgreSQL's bound node representation, not SQL emitted by a deparser.
// An unrecognized layout can only produce an unknown result.
export function parseTree(source: string): Node | undefined {
  if (source.length > 65536) return undefined;
  const tokens = source.match(/\\[\s\S]|[{}()[\]]|(?:\\[\s\S]|[^\s{}()[\]\\])+/g) ?? [];
  let index = 0;
  function read(depth: number): Node | undefined {
    const start = tokens[index++];
    if (!start || depth > 48) return undefined;
    const fields = new Map<string, Node[]>();
    if (start !== "{") return { tag: start, fields };
    const tag = tokens[index++];
    if (!tag) return undefined;
    while (tokens[index] !== "}") {
      const field = tokens[index++];
      if (!field?.startsWith(":") || fields.has(field)) return undefined;
      const list: Node[] = [];
      const sequence = tokens[index] === "(";
      if (sequence) index++;
      while (!sequence || tokens[index] !== ")") {
        const item = read(depth + 1);
        if (!item) return undefined;
        list.push(item);
        if (!sequence) break;
      }
      if (sequence) index++;
      if (field === ":constvalue" && tokens[index] === "[") {
        index++;
        while (tokens[index] !== "]") {
          const byte = tokens[index++];
          if (!byte || !/^-?\d+$/.test(byte)) return undefined;
          list.push({ tag: byte, fields: new Map() });
        }
        index++;
      }
      fields.set(field, list);
    }
    index++;
    return { tag, fields };
  }
  const root = read(0);
  return index === tokens.length ? root : undefined;
}
export const field = (node: Node | undefined, name: string) => node?.fields.get(":" + name)?.[0];
export const value = (node: Node | undefined, name: string) => field(node, name)?.tag;

export function scalarTarget(node: Node | undefined): Node | undefined {
  if (node?.tag === "SUBLINK" && value(node, "subLinkType") === "4") {
    const query = field(node, "subselect");
    if (
      query?.tag !== "QUERY" ||
      value(query, "commandType") !== "1" ||
      [
        "rtable",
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
      ].some((k) => value(query, k) !== "<>") ||
      value(field(query, "jointree"), "quals") !== "<>" ||
      query.fields.get(":targetList")?.length !== 1
    )
      return undefined;
    return scalarTarget(field(field(query, "targetList"), "expr"));
  }
  return node;
}
export function identity(node: Node | undefined, uid: number | null, table: Table) {
  node = scalarTarget(node);
  if (
    node?.tag === "SQLVALUEFUNCTION" &&
    value(node, "op") === "10" &&
    value(node, "type") === "19"
  )
    return "role";
  if (
    node?.tag === "FUNCEXPR" &&
    ((uid !== null && value(node, "funcid") === String(uid)) ||
      table.subjects?.has(Number(value(node, "funcid")))) &&
    value(node, "args") === "<>"
  )
    return "subject";
  return undefined;
}

function returnsArgument(body: string) {
  const query = parseTree(body);
  const expr = field(field(query, "targetList"), "expr");
  return (
    query?.tag === "QUERY" &&
    value(query, "isReturn") === "true" &&
    value(query, "commandType") === "1" &&
    value(query, "rtable") === "<>" &&
    query.fields.get(":targetList")?.length === 1 &&
    expr?.tag === "PARAM" &&
    value(expr, "paramkind") === "0" &&
    value(expr, "paramid") === "1" &&
    value(expr, "paramtype") === "16"
  );
}
function decodePolicy(
  source: string,
  table: Table,
  uid: number | null,
  mode: "exact" | "upper",
): Predicate | undefined {
  const column = (n: Node | undefined) =>
    n?.tag === "VAR" && value(n, "varlevelsup") === "0" && value(n, "varno") === "1"
      ? table.columns.find(
          (c) => String(c.num) === value(n, "varattno") && String(c.type) === value(n, "vartype"),
        )
      : undefined;
  function decode(n: Node | undefined): Predicate | undefined {
    const args = n?.fields.get(":args") ?? [];
    switch (n?.tag) {
      case "FUNCEXPR": {
        const helper = table.policies
          .flatMap((p) => p.helpers)
          .find((h) => String(h.oid) === value(n, "funcid"));
        if (!helper || helper.reason) return undefined;
        const plan = table.helpers?.get(helper.oid);
        if (plan && helper.source) {
          const actual = value(n, "args") === "<>" ? [] : args;
          if (actual.some((a) => a.tag === "NAMEDARGEXPR")) return undefined;
          const terms = actual.map(decode);
          const columns = actual.map(column);
          if (actual.some((_, i) => !terms[i] && !columns[i])) return undefined;
          return scalar(plan, terms, columns);
        }
        if (args.length !== 1 || !helper.body || !returnsArgument(helper.body)) return undefined;
        return decode(args[0]);
      }
      case "VAR": {
        const c = column(n);
        return c?.type === 16 ? { kind: "boolean", column: c } : undefined;
      }
      case "CONST": {
        if (value(n, "consttype") !== "16") return undefined;
        if (value(n, "constisnull") === "true") return constant(null);
        const bytes = n.fields.get(":constvalue")?.slice(1);
        if (!bytes?.length || bytes.some((b) => b.tag !== "0" && b.tag !== "1")) return undefined;
        return constant(bytes.some((v) => v.tag === "1"));
      }
      case "OPEXPR": {
        if (args.length !== 2) return undefined;
        const left = column(args[0]);
        const c = left ?? column(args[1]);
        const kind = identity(args[left ? 1 : 0], uid, table);
        if (!c || !kind) return undefined;
        const op = value(n, "opno");
        const [eq, ne] = kind === "subject" ? ["2972", "2973"] : ["93", "643"];
        if (c.type !== (kind === "subject" ? 2950 : 19)) return undefined;
        const comparison: Predicate = { kind, column: c };
        return op === eq ? comparison : op === ne ? negate(comparison) : undefined;
      }
      case "CASEEXPR": {
        if (
          value(n, "arg") !== "<>" ||
          value(n, "casetype") !== "16" ||
          !args.length ||
          args.length > 32
        )
          return undefined;
        let result = decode(field(n, "defresult"));
        if (!result) return undefined;
        for (const arm of [...args].reverse()) {
          if (arm.tag !== "CASEWHEN") return undefined;
          const test = decode(field(arm, "expr"));
          const yes = decode(field(arm, "result"));
          if (!test || !yes) return undefined;
          result = { kind: "case", test, yes, no: result };
        }
        return result;
      }
      case "COALESCEEXPR": {
        if (value(n, "coalescetype") !== "16" || !args.length) return undefined;
        const terms = args.map(decode);
        return terms.every((t) => t !== undefined) ? { kind: "coalesce", terms } : undefined;
      }
      case "BOOLEXPR": {
        const kind = value(n, "boolop");
        const terms = args.map(decode);
        if (kind === "not") return terms.length === 1 && terms[0] ? negate(terms[0]) : undefined;
        if (
          (kind === "and" || kind === "or") &&
          terms.length > 0 &&
          terms.every((t) => t !== undefined)
        )
          return { kind, terms };
        return undefined;
      }
      case "BOOLEANTEST":
      case "NULLTEST": {
        const c = column(field(n, "arg"));
        if (n.tag === "NULLTEST" && c && [19, 2950].includes(c.type)) {
          const term: Predicate = { kind: "null_column", column: c };
          return value(n, "nulltesttype") === "0"
            ? term
            : value(n, "nulltesttype") === "1"
              ? negate(term)
              : undefined;
        }
        const arg = decode(field(n, "arg"));
        if (!arg) return undefined;
        const index =
          n.tag === "BOOLEANTEST"
            ? Number(value(n, "booltesttype"))
            : 4 + Number(value(n, "nulltesttype"));
        if (!Number.isInteger(index) || index < 0 || index > 5) return undefined;
        const test: Predicate = {
          kind: "is",
          arg,
          value: index < 2 ? true : index < 4 ? false : null,
        };
        return index % 2 === 1 ? negate(test) : test;
      }
      default:
        return undefined;
    }
  }
  // Only weaken positive positions. In particular NOT, IS NOT TRUE and
  // COALESCE cannot pass a weakened child through unchanged.
  function necessary(n: Node | undefined): Predicate {
    const args = n?.fields.get(":args") ?? [];
    if (n?.tag === "BOOLEXPR" && args.length) {
      const kind = value(n, "boolop");
      if (kind === "and" || kind === "or") return { kind, terms: args.map(necessary) };
    }
    if (n?.tag === "BOOLEANTEST" && value(n, "booltesttype") === "0")
      return necessary(field(n, "arg"));
    if (
      n?.tag === "CASEEXPR" &&
      value(n, "arg") === "<>" &&
      value(n, "casetype") === "16" &&
      args.length &&
      args.every((a) => a.tag === "CASEWHEN")
    ) {
      const terms: Predicate[] = args.map((a) => ({
        kind: "and",
        terms: [necessary(field(a, "expr")), necessary(field(a, "result"))],
      }));
      // Ignoring the fall-through condition admits extra rows, never fewer.
      terms.push(necessary(field(n, "defresult")));
      return { kind: "or", terms };
    }
    return decode(n) ?? constant(true);
  }
  const node = parseTree(source);
  return mode === "upper" ? necessary(node) : decode(node);
}

export function policyPhases(op: Operation): readonly ("using" | "check")[] {
  return op === "update" ? ["using", "check"] : op === "insert" ? ["check"] : ["using"];
}

export function policyTerms(
  t: Table,
  op: Operation,
  phase: "using" | "check",
): readonly { policy: Policy; source: string }[] | undefined {
  if (!t.policies.length) return [];
  const markers = t.program?.[op]?.[phase];
  if (!markers) return undefined;
  const terms: { policy: Policy; source: string }[] = [];
  for (const marker of markers) {
    if (!Number.isSafeInteger(marker) || marker < 2) return undefined;
    const index = Math.floor((marker - 2) / 2);
    const sourcePhase = (marker - 2) % 2 === 0 ? "using" : "check";
    const policy = t.policies[index];
    if (!policy) return undefined;
    const source = sourcePhase === "using" ? policy.using : policy.check;
    if (source === null) return undefined;
    terms.push({ policy, source });
  }
  return terms;
}

// A nullable key can satisfy a permissive OR even if every other branch is false.
// Require the same witness in both UPDATE phases and rule out restrictive filters.
export function nullableAlternative(t: Table, op: Operation) {
  function candidates(n: Node | undefined): number[] {
    if (n?.tag === "BOOLEXPR" && value(n, "boolop") === "or")
      return (n.fields.get(":args") ?? []).flatMap(candidates);
    if (
      n?.tag !== "NULLTEST" ||
      value(n, "nulltesttype") !== "0" ||
      value(n, "argisrow") !== "false"
    )
      return [];
    const col = field(n, "arg");
    if (col?.tag !== "VAR" || value(col, "varno") !== "1" || value(col, "varlevelsup") !== "0")
      return [];
    const c = t.columns.find(
      (x) => String(x.num) === value(col, "varattno") && String(x.type) === value(col, "vartype"),
    );
    return c && !c.required && [16, 19, 20, 23, 25, 2950].includes(c.type) ? [c.num] : [];
  }
  const phases = policyPhases(op).map((phase) => {
    const terms = policyTerms(t, op, phase);
    if (!terms) return undefined;
    if (terms.some(({ policy }) => !policy.permissive)) return [];
    return terms.flatMap(({ source }) => candidates(parseTree(source)));
  });
  if (phases.some((phase) => phase === undefined)) return undefined;
  return t.columns.find((c) => phases.every((p) => p?.includes(c.num)));
}

export interface Evidence {
  kind: string;
  condition: string;
  via?: readonly string[];
  schema?: string;
  table?: string;
  name?: string;
  column?: string;
  phase?: string;
  mode?: string;
  subject?: string;
  key?: string;
  via_lookup?: boolean;
  default_subject?: boolean;
  alternative?: boolean;
  security_definer?: boolean;
  array_membership?: boolean;
  identity_assumptions?: readonly string[];
}
type Relation = { schema: string; table: string };

function mandatoryRow(n: Node | undefined, t: Table): Relation | undefined {
  if (n?.tag === "FUNCEXPR") {
    const plan = t.helpers?.get(Number(value(n, "funcid")));
    const row = helperRow(plan);
    return row ? { schema: row.schema, table: row.table } : undefined;
  }
  if (n?.tag === "BOOLEANTEST" && value(n, "booltesttype") === "0")
    return mandatoryRow(field(n, "arg"), t);
  if (n?.tag !== "BOOLEXPR") return undefined;
  const args = n.fields.get(":args") ?? [];
  const rows = args.map((child) => mandatoryRow(child, t));
  if (value(n, "boolop") === "and") return rows.find((r) => !!r);
  return value(n, "boolop") === "or" ? commonRow(rows) : undefined;
}
function commonRow(rows: readonly (Relation | undefined)[]) {
  const first = rows[0];
  return first && rows.every((r) => r?.schema === first.schema && r.table === first.table)
    ? first
    : undefined;
}

export function policyGate(
  t: Table,
  op: Operation,
  phase: "using" | "check",
  uid: number | null,
  facts: Evidence[] = [],
  mode: "exact" | "upper" = "exact",
): Predicate | undefined {
  const permissive: Predicate[] = [];
  const restrictive: Predicate[] = [];
  let unsupported = false;
  const alternatives: (Relation | undefined)[] = [];
  let mandatory: Relation | undefined;
  const terms = policyTerms(t, op, phase);
  if (!terms) return undefined;
  for (const { policy, source } of terms) {
    const term = decodePolicy(source, t, uid, mode);
    facts.push({
      kind: "policy",
      name: policy.name,
      phase,
      mode: policy.permissive ? "permissive" : "restrictive",
      ...(term ? evidence(term) : { condition: "unsupported" }),
    });
    if (t.helpers?.size) {
      const row = term ? undefined : mandatoryRow(parseTree(source), t);
      if (policy.permissive) alternatives.push(row);
      else mandatory ??= row;
    }
    if (term) (policy.permissive ? permissive : restrictive).push(term);
    else {
      unsupported = true;
      for (const helper of policy.helpers) {
        const plan = t.helpers?.get(helper.oid);
        facts.push({
          kind: "dependency",
          name: helper.name,
          phase,
          condition:
            helper.arraySource && !t.arrayProofs?.has(helper.oid)
              ? "unverified_array_origin"
              : helperCondition(helper, plan),
          ...(plan?.via ? { via: plan.via } : {}),
        });
      }
    }
  }
  if (unsupported) {
    const row = mandatory ?? commonRow(alternatives);
    if (row && alternatives.length)
      facts.push({ kind: "required_row", condition: "relation_nonempty", phase, ...row });
    return undefined;
  }
  return {
    kind: "and",
    terms: [{ kind: "or", terms: permissive }, ...restrictive],
  };
}
