import type { Operation, Table } from "./catalog.ts";
import { boundSubject } from "./bound-subject.ts";
import { correlatedOuterColumn, keyOrigin, singleRelation } from "./key-origin.ts";
import { linkParameters } from "./link-inputs.ts";
import { field, identity, parseTree, policyTerms, value, type Node } from "./policy.ts";

type Link =
  | { column: string; direct: true }
  | {
      schema: string;
      table: string;
      column: string;
      key: string;
      subject: string;
      via_lookup: boolean;
      default_subject: boolean;
      security_definer?: true;
    };

function call(node: Node, table: Table, uid: number | null): Link | undefined {
  const oid = Number(value(node, "funcid"));
  const plan = table.helpers?.get(oid);
  const links = table.links;
  if (!plan || !links) return undefined;
  const h = plan.helper;
  const supplied = value(node, "args") === "<>" ? [] : (node.fields.get(":args") ?? []);
  const required = h.arguments.length - h.defaults;
  if (
    supplied.length < required ||
    supplied.length > h.arguments.length ||
    supplied.some((a) => a.tag === "NAMEDARGEXPR")
  )
    return undefined;
  const row = linkParameters(plan, links.relations);
  if (!row) return undefined;
  // proargdefaults is a list of bound expressions for the trailing parameters only.
  const defaults = h.defaultTree
    ? parseTree(`{DEFAULTS :args ${h.defaultTree}}`)?.fields.get(":args")
    : undefined;
  const actor = row.equalities.find((eq) => {
    if (eq.type !== 2950 || eq.lookup) return false;
    const arg = supplied[eq.index];
    if (arg) return identity(arg, table.canCallUid ? uid : null, table) === "subject";
    if (defaults?.length !== h.defaults) return false;
    const fallback = defaults[eq.index - required];
    if (
      fallback?.tag !== "FUNCEXPR" ||
      value(fallback, "args") !== "<>" ||
      value(fallback, "funcresulttype") !== "2950"
    )
      return false;
    const id = Number(value(fallback, "funcid"));
    return (
      (id === uid && table.canCallUid) ||
      (links.subjects.has(id) && h.defaultSubjects?.some((s) => s.oid === id))
    );
  });
  if (!actor) return undefined;
  for (const key of row.equalities) {
    if (key.column === actor.column || key.index === actor.index) continue;
    const input = supplied[key.index];
    const column = keyOrigin(input, table, links.lookups);
    if (column)
      return {
        schema: row.schema,
        table: row.table,
        subject: actor.column,
        key: key.column,
        column: column.name,
        via_lookup: key.lookup || input?.tag !== "VAR",
        default_subject: actor.index >= supplied.length,
      };
  }
  return undefined;
}

function definerCall(node: Node | undefined, table: Table): Link | undefined {
  if (node?.tag !== "FUNCEXPR") return undefined;
  const proof = table.definerProofs?.get(Number(value(node, "funcid")));
  const supplied = value(node, "args") === "<>" ? [] : (node.fields.get(":args") ?? []);
  if (!proof || supplied.some((arg) => arg.tag === "NAMEDARGEXPR")) return undefined;
  const key = supplied[proof.index];
  if (key?.tag !== "VAR") return undefined;
  const column = keyOrigin(key, table, new Set());
  return column?.type === proof.type
    ? {
        schema: proof.schema,
        table: proof.table,
        column: column.name,
        key: proof.key,
        subject: proof.subject,
        via_lookup: false,
        default_subject: false,
        security_definer: true,
      }
    : undefined;
}

function existsDefinerCall(node: Node | undefined, table: Table): Link | undefined {
  if (node?.tag !== "SUBLINK" || value(node, "subLinkType") !== "0") return undefined;
  const query = field(node, "subselect");
  if (!singleRelation(query) || (query?.fields.get(":targetList")?.length ?? 0) !== 1)
    return undefined;
  const jointree = field(query, "jointree");
  const outer = correlatedOuterColumn(field(jointree, "quals"), table);
  if (!outer) return undefined;
  const quals = field(jointree, "quals");
  if (quals?.tag !== "BOOLEXPR" || value(quals, "boolop") !== "and") return undefined;
  const conjuncts = quals.fields.get(":args") ?? [];
  for (const expression of conjuncts) {
    if (expression.tag !== "FUNCEXPR") continue;
    const proof = table.definerProofs?.get(Number(value(expression, "funcid")));
    const args = expression.fields.get(":args") ?? [];
    if (!proof || args.some((arg) => arg.tag === "NAMEDARGEXPR")) continue;
    const key = args[proof.index];
    if (
      key?.tag !== "VAR" ||
      value(key, "varno") !== "1" ||
      value(key, "varlevelsup") !== "0" ||
      Number(value(key, "vartype")) !== proof.type
    )
      continue;
    return {
      schema: proof.schema,
      table: proof.table,
      column: outer.name,
      key: proof.key,
      subject: proof.subject,
      via_lookup: true,
      default_subject: false,
      security_definer: true,
    };
  }
  return undefined;
}

function definerSubjectRequired(node: Node | undefined, table: Table): boolean {
  if (node?.tag === "SUBLINK") return existsDefinerCall(node, table) !== undefined;
  if (node?.tag === "FUNCEXPR")
    return table.definerProofs?.has(Number(value(node, "funcid"))) ?? false;
  if (node?.tag === "BOOLEANTEST" && value(node, "booltesttype") === "0")
    return definerSubjectRequired(field(node, "arg"), table);
  if (node?.tag !== "BOOLEXPR") return false;
  const branches = node.fields.get(":args") ?? [];
  if (!branches.length) return false;
  if (value(node, "boolop") === "and")
    return branches.some((branch) => definerSubjectRequired(branch, table));
  if (value(node, "boolop") === "or")
    return branches.every((branch) => definerSubjectRequired(branch, table));
  return false;
}

export function definerSubjectCloses(
  table: Table,
  op: Operation,
  phase: "using" | "check",
): boolean {
  const terms = policyTerms(table, op, phase);
  if (!terms || !terms.length) return false;
  const permissive = terms.filter(({ policy }) => policy.permissive);
  const restrictive = terms.filter(({ policy }) => !policy.permissive);
  return (
    (permissive.length > 0 &&
      permissive.every(({ source }) => definerSubjectRequired(parseTree(source), table))) ||
    restrictive.some(({ source }) => definerSubjectRequired(parseTree(source), table))
  );
}

export function callerLinks(
  table: Table,
  op: Operation,
  phase: "using" | "check",
  uid: number | null,
): Link[] | undefined {
  const inputs = table.links;
  function prove(n: Node | undefined): Link[] | undefined {
    const exists = existsDefinerCall(n, table);
    if (exists) return [exists];
    if (n?.tag === "OPEXPR" && value(n, "opno") === "2972") {
      const args = n.fields.get(":args") ?? [];
      if (args.length !== 2) return undefined;
      const column = args.find((a) => a.tag === "VAR");
      const subject = args.find((a) => a !== column);
      if (
        column &&
        (boundSubject(subject) ||
          identity(subject, table.canCallUid ? uid : null, table) === "subject")
      ) {
        const origin = keyOrigin(column, table, new Set());
        if (origin?.type === 2950) return [{ direct: true, column: origin.name }];
      }
    }
    if (inputs && n?.tag === "OPEXPR" && value(n, "opno") === "410") {
      const args = n.fields.get(":args") ?? [];
      if (args.length !== 2) return undefined;
      for (const [candidate, other] of [
        [args[0], args[1]],
        [args[1], args[0]],
      ]) {
        if (candidate?.tag !== "FUNCEXPR" || value(candidate, "args") !== "<>") continue;
        const id = Number(value(candidate, "funcid"));
        const maps = inputs.mappings.get(id);
        if (
          !maps ||
          !table.policies.some((p) => p.helpers.some((h) => h.oid === id && h.lookupSource))
        )
          continue;
        const column = keyOrigin(other, table, inputs.lookups);
        if (column)
          return maps.map((m) => ({
            schema: m.schema,
            table: m.table,
            key: m.key,
            subject: m.subject,
            column: column.name,
            via_lookup: other?.tag !== "VAR",
            default_subject: false,
          }));
      }
    }
    if (n?.tag === "FUNCEXPR") {
      const definer = definerCall(n, table);
      if (definer) return [definer];
      const link = call(n, table, uid);
      return link ? [link] : undefined;
    }
    if (n?.tag === "BOOLEANTEST" && value(n, "booltesttype") === "0") return prove(field(n, "arg"));
    if (n?.tag !== "BOOLEXPR") return undefined;
    const branches = n.fields.get(":args") ?? [];
    if (!branches.length) return undefined;
    if (value(n, "boolop") === "and") {
      for (const child of branches) {
        const links = prove(child);
        if (links) return links;
      }
    }
    if (value(n, "boolop") === "or") {
      const links = branches.map(prove);
      if (links.every((l) => l !== undefined)) return links.flat();
    }
    return undefined;
  }
  const alternatives: Link[] = [];
  let missing = false;
  const terms = policyTerms(table, op, phase);
  if (!terms) return undefined;
  for (const { policy, source } of terms) {
    const links = prove(parseTree(source));
    if (policy.permissive) {
      if (links) alternatives.push(...links);
      else missing = true;
    } else if (links) return links;
  }
  return !missing && alternatives.length ? alternatives : undefined;
}
