import { Effect } from "effect";
import type { Table } from "./catalog.ts";
import { problem, type ExampleInput } from "./intent.ts";
import { policyGate } from "./policy.ts";
import { atoms, evaluate, type Truth } from "./predicate.ts";

export const checkExample = Effect.fnUntraced(function* (
  e: ExampleInput,
  t: Table | undefined,
  version: number,
  uid: number | null,
  anonymous: boolean,
) {
  const error = (message: string) => ({
    ...problem("invalid_example", message),
    path: e.path,
    line: e.line,
  });
  if (!t) return yield* Effect.fail(error("The example names a missing table or role."));
  const { operation: op, read = [], returning = [] } = e;
  const columns: readonly string[] = e.columns ?? [];
  const lookup = (name: string) => t.columns.find((c) => c.name === name);
  for (const names of [columns, read, returning]) {
    if (new Set(names).size !== names.length || names.some((n) => !lookup(n)))
      return yield* Effect.fail(error("Use distinct existing columns in each list."));
  }
  const old = new Map<number, Truth>();
  const proposed = new Map<number, Truth>();
  for (const [name, v] of [...Object.entries(e.row ?? {}), ...Object.entries(e.set ?? {})]) {
    const c = lookup(name);
    if (
      !c ||
      (v === "null"
        ? c.required
        : typeof v === "boolean"
          ? c.type !== 16
          : ![2950, 19].includes(c.type) || (anonymous && c.type === 2950 && v === "caller"))
    )
      return yield* Effect.fail(
        error(
          "Use Boolean values for flags, caller or other for identity columns and null for nullable columns.",
        ),
      );
  }
  if (
    Object.keys(e.set ?? {}).some((n) => !columns.includes(n)) ||
    (op === "insert" && Object.keys(e.row ?? {}).some((n) => !columns.includes(n)))
  )
    return yield* Effect.fail(error("List each supplied write column in columns."));
  for (const c of t.columns) {
    const value = e.row?.[c.name];
    const next = op === "update" && columns.includes(c.name) ? e.set?.[c.name] : value;
    const encode = (v: boolean | string) => (v === "null" ? null : v === true || v === "caller");
    if (value !== undefined) old.set(c.num, encode(value));
    if (next !== undefined) proposed.set(c.num, encode(next));
  }
  const result = (observed: "allow" | "deny" | "unknown", code: string) => ({
    name: e.name,
    key: { schema: t.schema, table: t.table, role: t.role, operation: op },
    columns,
    read,
    returning,
    expected: e.expect,
    observed,
    code,
    status: observed === "unknown" ? "unknown" : observed === e.expect ? "pass" : "review",
    basis: "statement_policy_model",
    path: e.path,
    line: e.line,
  });
  const reads = [...read, ...returning];
  if (
    !t.usage ||
    (op === "delete" ? !t.delete : columns.some((n) => !lookup(n)?.[op])) ||
    reads.some((n) => !lookup(n)?.select)
  )
    return result("deny", "missing_statement_privilege");
  if (
    t.kind !== "r" ||
    t.rewrite ||
    version < 170000 ||
    version >= 180000 ||
    (op !== "select" && t.complex)
  )
    return result("unknown", "unsupported_statement");
  if (!t.enabled || t.bypass || (t.owner && !t.forced))
    return result("allow", "no_policy_enforcement");
  const gates = [];
  if (op !== "insert") {
    gates.push({ gate: policyGate(t, op, "using", uid), values: old, code: "using_filtered" });
    if (reads.length)
      gates.push({
        gate: policyGate(t, "select", "using", uid),
        values: old,
        code: "select_filtered",
      });
  }
  if (op === "insert" || op === "update") {
    gates.push({
      gate: policyGate(t, op, "check", uid),
      values: proposed,
      code: "with_check_rejected",
    });
    if (reads.length)
      gates.push({
        gate: policyGate(t, "select", "using", uid),
        values: proposed,
        code: "select_check_rejected",
      });
  }
  for (const { gate, values } of gates) {
    if (!gate) return result("unknown", "unsupported_expression");
    if (atoms(gate).some((c) => !values.has(c.num)))
      return result("unknown", "missing_example_value");
    if (!t.canCallUid && atoms(gate).some((c) => c.type === 2950) && uid !== null)
      return result("unknown", "helper_permission");
  }
  for (const { gate, values, code } of gates)
    if (gate && evaluate(gate, values, anonymous) !== true) return result("deny", code);
  return result("allow", "policy_admitted");
});
