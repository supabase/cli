import type { Node as SqlNode } from "@libpg-query/parser";
import { Effect } from "effect";
import type { Helper, HelperLookup, Table } from "./catalog.ts";
import type { Postgres } from "./postgres.ts";
import { arrayFlow, type ArrayOrigin } from "./array-flow.ts";
import { arraySelect, type Projection } from "./array-select.ts";
import { sqlName } from "./binding.ts";
import { field, value, type Node } from "./policy.ts";
import type { IdentityContract } from "./intent.ts";

export interface ArrayProof extends ArrayOrigin {
  assumptions: readonly string[];
}

function nullIdentity(node: SqlNode, role: string, identities: readonly IdentityContract[]) {
  if (!("FuncCall" in node)) return;
  const call = node.FuncCall;
  const names = call.funcname?.map(sqlName);
  if (
    call.funcformat !== "COERCE_EXPLICIT_CALL" ||
    call.agg_within_group ||
    call.func_variadic ||
    !names ||
    !(names.length === 1 || (names.length === 2 && names[0] === "public")) ||
    !names.at(-1) ||
    call.args?.length ||
    call.agg_star ||
    call.agg_distinct ||
    call.agg_filter ||
    call.agg_order ||
    call.over
  )
    return;
  const routine = names.at(-1);
  return identities.find(
    (candidate) =>
      candidate.role === role && candidate.schema === "public" && candidate.routine === routine,
  );
}

// Only catalog-checked type choices enter the projection. No user SQL is prepared.
function projectionSql({ key, filter }: Projection) {
  if (filter === "unnest")
    return "SELECT array_agg(x) FROM unnest($2::text[]) x WHERE x=ANY($1::text[])";
  const columns = filter === "subset" ? "" : `,NULL::${filter} AS actor`;
  const predicate = filter === "subset" ? "k::text=ANY($1::text[])" : `actor=($1::uuid)::${filter}`;
  return `SELECT array_agg(k::text) FROM (SELECT NULL::${key} AS k${columns}) AS t WHERE ${predicate}`;
}
function validRewrite(tree: Node | undefined, { key, filter }: Projection) {
  if (!tree || tree.tag !== "QUERY" || value(tree, "commandType") !== "1") return false;
  const agg = field(field(tree, "targetList"), "expr");
  if (
    agg?.tag !== "AGGREF" ||
    value(agg, "aggfnoid") !== "2335" ||
    value(agg, "aggtype") !== "1009"
  )
    return false;
  const uuidText = (n: Node | undefined) =>
    n?.tag === "COERCEVIAIO" && value(n, "resulttype") === "25" ? field(n, "arg") : undefined;
  const variable = (n: Node | undefined, index: string, type: string) =>
    n?.tag === "VAR" &&
    value(n, "varno") === "1" &&
    value(n, "varattno") === index &&
    value(n, "vartype") === type;
  const projected = (n: Node | undefined) =>
    key === "uuid" ? variable(uuidText(n), "1", "2950") : variable(n, "1", "25");
  if (!projected(field(field(agg, "args"), "expr"))) return false;
  const quals = field(field(tree, "jointree"), "quals");
  const [left, right] = quals?.fields.get(":args") ?? [];
  if (value(quals, "opno") !== (filter === "uuid" ? "2972" : "98")) return false;
  const parameter = filter === "text" ? uuidText(right) : right;
  if (parameter?.tag !== "PARAM" || value(parameter, "paramid") !== "1") return false;
  if (filter === "uuid" || filter === "text")
    return (
      quals?.tag === "OPEXPR" &&
      variable(left, "2", filter === "uuid" ? "2950" : "25") &&
      value(parameter, "paramtype") === "2950"
    );
  if (
    filter === "unnest" &&
    value(field(field(field(tree, "rtable"), "functions"), "funcexpr"), "funcid") !== "2331"
  )
    return false;
  return (
    quals?.tag === "SCALARARRAYOPEXPR" &&
    value(quals, "useOr") === "true" &&
    projected(left) &&
    value(parameter, "paramtype") === "1009"
  );
}

export const prepareArrayProofs = Effect.fn("DbRls.prepareArrayProofs")(function* (
  tables: readonly Table[],
  load: HelperLookup,
  parser: typeof import("@libpg-query/parser"),
  pg: Postgres | undefined,
  identities: readonly IdentityContract[],
) {
  const proofs = new Map<string, Map<number, ArrayProof>>();
  const candidates = new Map<string, { role: string; helper: Helper }>();
  for (const table of tables)
    for (const policy of table.policies)
      for (const helper of policy.helpers)
        if (helper.arraySource)
          candidates.set(JSON.stringify([table.role, helper.oid]), { role: table.role, helper });
  if (!pg || !candidates.size || candidates.size > 256) return proofs;

  const requests = new Map<string, { schema: string; relation: string }>();
  const discovered = new Set<string>();
  // Discover tables before loading column types. Only the second pass can issue a proof.

  for (const [key, { role, helper }] of candidates) {
    const origin = arrayFlow(parser, helper.arraySource ?? "", helper.names, {
      isNull: (expr) => !!nullIdentity(expr, role, identities),
      select: (query) => {
        for (const from of query.fromClause ?? [])
          if ("RangeVar" in from && from.RangeVar.relname) {
            const schema = from.RangeVar.schemaname ?? "public";
            const relation = from.RangeVar.relname;
            requests.set(JSON.stringify([schema, relation]), { schema, relation });
          }
        return { schema: "", table: "", key: "", subject: "" };
      },
    });
    if (origin) discovered.add(key);
  }
  if (!discovered.size || !requests.size || requests.size > 256) return proofs;
  const bindings = yield* load([], [], [...requests.values()]);

  const validated = new Map<string, boolean>();
  for (const [key, { role, helper }] of candidates) {
    if (!discovered.has(key)) continue;
    const required = new Map<string, Projection>();
    const assumptions = new Set<string>();
    const verified = arrayFlow(parser, helper.arraySource ?? "", helper.names, {
      isNull: (expr) => {
        const identity = nullIdentity(expr, role, identities);
        if (!identity) return false;
        assumptions.add(`public.${identity.routine}()`);
        return true;
      },
      select: (query, origins, variables, arrays) =>
        arraySelect(query, origins, variables, bindings.relations, arrays, (p) =>
          required.set(projectionSql(p), p),
        ),
    });
    if (!verified || !required.size) continue;
    for (const [sql, projection] of required)
      if (!validated.has(sql)) validated.set(sql, validRewrite(yield* pg.rewrite(sql), projection));
    if ([...required.keys()].some((sql) => !validated.get(sql))) continue;
    const roleProofs = proofs.get(role) ?? new Map<number, ArrayProof>();
    proofs.set(role, roleProofs);
    roleProofs.set(helper.oid, { ...verified, assumptions: [...assumptions] });
  }
  yield* Effect.annotateCurrentSpan({
    "rls.array_candidates": candidates.size,
    "rls.array_projections": validated.size,
    "rls.array_proofs": [...proofs.values()].reduce((sum, m) => sum + m.size, 0),
  });
  return proofs;
});
