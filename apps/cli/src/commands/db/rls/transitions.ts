import type { Table, Column } from "./catalog.ts";
import { classify, type Predicate } from "./predicate.ts";
import { policyGate } from "./policy.ts";

function fixedValues(column: Column, supabase: boolean): Predicate[] {
  if (column.type === 16) {
    const arg: Predicate = { kind: "boolean", column };
    return [true, false, null].map((value) => ({ kind: "is", arg, value }));
  }
  if (column.type !== 19 && column.type !== 2950) return [];
  const values: Predicate[] = [{ kind: "null_column", column }];
  if (column.type === 19) values.push({ kind: "role", column });
  else if (supabase) values.push({ kind: "subject", column });
  return values;
}

export function checkTransition(
  t: Table,
  column: Column,
  version: number,
  supabase: boolean,
  uid: number | null,
  membership?: { required: boolean; supported: boolean; closed: boolean },
) {
  const result = (status: "pass" | "denied" | "review" | "unknown", code: string) => ({
    key: { schema: t.schema, table: t.table, role: t.role, operation: "update" },
    column: column.name,
    property: "immutable",
    status,
    code,
  });
  if (!t.usage || (!t.update && !t.columns.some((c) => c.update)))
    return result("denied", "no_grant");
  if (t.kind !== "r" || t.rewrite || t.mutates) return result("unknown", "write_effects");
  if (!column.update) return result("pass", "no_column_update");
  if (!t.enabled || t.bypass || (t.owner && !t.forced))
    return result("review", "no_policy_enforcement");
  if (version < 170000 || version >= 180000) return result("unknown", "unsupported_postgres");
  if (membership?.closed) return result("denied", "policy_closed");
  if (membership?.required && membership.supported)
    return result("review", "membership_not_immutable");
  const anonymous = supabase && t.role === "anon";
  const before = policyGate(t, "update", "using", supabase ? uid : null);
  const after = policyGate(t, "update", "check", supabase ? uid : null);
  if (!before || !after) return result("unknown", "unsupported_expression");
  const gates = [before, after];
  for (const gate of gates) {
    const state = classify(gate, undefined, anonymous, supabase);
    if (state === "closed") return result("denied", "policy_closed");
    if (state === "budget") return result("unknown", "analysis_limit");
  }
  const candidates = fixedValues(column, supabase);
  if (!candidates.length) return result("unknown", "unsupported_transition_type");
  // Two different UUIDs or role names can both be unequal to the caller.
  for (const expected of candidates) {
    const checks = gates.map((g) => classify(g, expected, anonymous, supabase));
    if (checks.includes("budget")) return result("unknown", "analysis_limit");
    if (checks.every((c) => c === "within")) return result("pass", "same_value_required");
  }
  return result("review", "reassignment_not_excluded");
}
