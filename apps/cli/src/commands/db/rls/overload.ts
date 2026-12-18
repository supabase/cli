import type { Helper } from "./catalog.ts";
import type { Postgres } from "./postgres.ts";
import { Effect } from "effect";

const supported = new Map([
  [16, "pg_catalog.bool"],
  [19, "pg_catalog.name"],
  [20, "pg_catalog.int8"],
  [21, "pg_catalog.int2"],
  [23, "pg_catalog.int4"],
  [25, "pg_catalog.text"],
  [26, "pg_catalog.oid"],
  [114, "pg_catalog.json"],
  [2950, "pg_catalog.uuid"],
  [3802, "pg_catalog.jsonb"],
]);
function safeType(oid: number) {
  return Number.isSafeInteger(oid) ? supported.get(oid) : undefined;
}

export const resolveOverload = Effect.fnUntraced(function* (
  postgres: Postgres | undefined,
  candidates: readonly Helper[],
  types: readonly (number | null | undefined)[],
) {
  if (!postgres) return "helper_overload";
  if (types.some((type) => type === undefined)) return "helper_argument";
  if (candidates.some((helper) => helper.variadic)) return "helper_overload";
  if (!candidates.length) return "helper_overload";

  const enumOids = new Set(candidates.flatMap((helper) => helper.enumArguments));
  const enumTypes = new Map<number, number>();
  const enumNames = new Map<number, string>();
  for (const oid of enumOids) {
    const synthetic = yield* postgres.createEnum;
    if (!synthetic) return "helper_overload";
    enumTypes.set(oid, synthetic.oid);
    enumNames.set(oid, `pg_temp.${synthetic.name}`);
  }
  const typeName = (oid: number) => {
    const builtin = safeType(oid);
    if (builtin) return builtin;
    return enumNames.get(oid);
  };
  for (let index = 0; index < types.length; index++) {
    const type = types[index];
    if (type === undefined) return "helper_argument";
    if (type !== null && !safeType(type) && !enumOids.has(type)) return "helper_argument";
    if (type === null) {
      const possible = candidates.flatMap((candidate) => {
        const argument = candidate.arguments[index];
        return argument === undefined ||
          candidate.arguments.length - candidate.defaults > types.length
          ? []
          : [argument];
      });
      if (possible.some((argument) => enumOids.has(argument)) && new Set(possible).size > 1)
        return "helper_overload";
    }
  }

  const sqlTypes = types.map((type) => (type === null ? null : typeName(type ?? -1)));
  if (sqlTypes.some((type) => type === undefined)) return "helper_argument";
  const identifier = `_rls_overload_${crypto.randomUUID().replaceAll("-", "")}`;
  for (const helper of candidates) {
    const args = helper.arguments.map(typeName);
    if (args.some((arg) => arg === undefined)) return "helper_overload";
    const defaults = helper.defaults;
    if (defaults > args.length) return "helper_defaults";
    const created = yield* postgres.exec(
      `CREATE FUNCTION pg_temp.${identifier}(${args.map((arg, i) => `a${i} ${arg}${i >= args.length - defaults ? " DEFAULT NULL" : ""}`).join(",")}) RETURNS boolean LANGUAGE SQL IMMUTABLE AS 'SELECT false'`,
    );
    if (!created) return "helper_overload";
  }
  const call = `SELECT pg_temp.${identifier}(${sqlTypes.map((type) => (type === null ? "NULL" : `NULL::${type}`)).join(",")})`;
  const tree = yield* postgres.rewrite(call);
  const expression = tree?.fields.get(":targetList")?.[0]?.fields.get(":expr")?.[0];
  if (expression?.tag !== "FUNCEXPR") return "helper_overload";
  const id = Number(expression.fields.get(":funcid")?.[0]?.tag);
  if (!Number.isSafeInteger(id) || id <= 0) return "helper_overload";
  const selected = yield* postgres.signature(id);
  if (!selected) return "helper_overload";
  if (selected.length !== types.length) return "helper_defaults";
  if (
    types.some(
      (type, index) =>
        type !== null && type !== undefined && (enumTypes.get(type) ?? type) !== selected[index],
    )
  )
    return "helper_argument";
  const matches = candidates.filter(
    (candidate) =>
      candidate.arguments.length === selected.length &&
      candidate.arguments.every((type, index) => (enumTypes.get(type) ?? type) === selected[index]),
  );
  return matches.length === 1 ? (matches[0] ?? "helper_overload") : "helper_overload";
});
