import type { Operation, Table } from "./catalog.ts";
import { boundSubject } from "./bound-subject.ts";
import { keyOrigin } from "./key-origin.ts";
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

export function callerLinks(
  table: Table,
  op: Operation,
  phase: "using" | "check",
  uid: number | null,
): Link[] | undefined {
  const inputs = table.links;
  function prove(n: Node | undefined): Link[] | undefined {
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
