import { callerLinks, definerSubjectCloses } from "./caller-link.ts";
import { checkTransition } from "./transitions.ts";
import { inspectRoute } from "./routes.ts";
import { bindRelationship } from "./relationship.ts";
import { checkExample } from "./examples.ts";
import { gatewayRoles } from "./supabase.ts";
import { Effect } from "effect";
import { operations, type Inventory, type Operation, type Table } from "./catalog.ts";
import type { CheckFlags } from "./check.command.ts";
import {
  bindIntent,
  problem,
  qualifiedName,
  type RuleInput,
  type ExampleInput,
  type Source,
} from "./intent.ts";
import {
  policyGate,
  policyPhases,
  policyTerms,
  nullableAlternative,
  type Evidence,
} from "./policy.ts";
import { reproduceReads, type ReadCase } from "./reproduce.ts";
import { classify, type Predicate } from "./predicate.ts";

export interface CheckResult {
  key: { schema: string; table: string; role: string; operation: Operation };
  grant_sources: Table["grants"];
  relationship?: Effect.Success<ReturnType<typeof bindRelationship>>;
  readonly property:
    | "grant_limit"
    | "direct_privilege"
    | "rls_enforcement"
    | "row_limit"
    | "caller_match";
  readonly basis: "catalog" | "policy_model" | "incomplete";
  readonly status: "pass" | "denied" | "review" | "violation" | "unknown";
  intent: Source | null;
  readonly code: string;
  evidence: Evidence[];
  next_action: string;
}
interface Bound {
  source: Source;
  predicate?: Predicate;
  relationship?: Effect.Success<ReturnType<typeof bindRelationship>>;
}

function assess(
  t: Table,
  op: Operation,
  uid: number | null,
  anonymous: boolean,
  version: number,
  supabase: boolean,
  cases: Map<CheckResult, ReadCase>,
  rule?: Bound,
): CheckResult {
  const key = { schema: t.schema, table: t.table, role: t.role, operation: op };
  const facts: Evidence[] = [];
  const result = (
    property: CheckResult["property"],
    basis: CheckResult["basis"],
    status: CheckResult["status"],
    code: string,
    next_action = "none",
  ): CheckResult => ({
    key,
    grant_sources: t.grants.filter((g) => g.operation === op),
    ...(rule?.relationship ? { relationship: rule.relationship } : {}),
    property,
    basis,
    status,
    code,
    intent: rule?.source ?? null,
    evidence: facts,
    next_action,
  });
  const columnGrants = op === "delete" ? [] : t.columns.filter((c) => c[op]);
  const extra = columnGrants.filter(
    (c) => rule?.source.columns && !rule.source.columns.includes(c.name),
  );
  if (extra.length) {
    for (const c of extra)
      facts.push({ kind: "grant", condition: "outside_limit", column: c.name });
    return result(
      "grant_limit",
      "catalog",
      "violation",
      "column_grant_outside_intent",
      "inspect_grant",
    );
  }
  if (!t.usage || (!t[op] && !columnGrants.length)) {
    facts.push({ kind: "grant", condition: t.usage ? "absent" : "no_schema_usage" });
    return result("direct_privilege", "catalog", "denied", "no_grant");
  }
  facts.push({ kind: "grant", condition: t[op] ? "table" : "column" });
  for (const c of columnGrants)
    if (!t[op]) facts.push({ kind: "grant", condition: "granted", column: c.name });
  const bound = rule ? "row_limit" : "caller_match";
  if (t.kind === "f")
    return result(bound, "incomplete", "unknown", "foreign_table", "inspect_table");
  if (t.rewrite) return result(bound, "incomplete", "unknown", "rewrite_rules", "inspect_table");
  if (!t.enabled)
    return result("rls_enforcement", "catalog", "review", "rls_disabled", "inspect_table");
  if (t.bypass || (t.owner && !t.forced))
    return result("rls_enforcement", "catalog", "review", "rls_bypassed", "inspect_role");
  if (version < 170000 || version >= 180000)
    return result(bound, "incomplete", "unknown", "unsupported_postgres", "inspect_version");
  if (policyPhases(op).some((phase) => policyTerms(t, op, phase) === undefined))
    return result(bound, "incomplete", "unknown", "policy_rewrite_unavailable", "inspect_policy");
  if (rule?.relationship) {
    const rel = rule.relationship;
    for (const phase of rel.phases)
      for (const name of phase.policies)
        facts.push({ kind: "relationship", phase: phase.phase, name, condition: "membership" });
    if (rel.closed) return result(bound, "policy_model", "denied", "policy_closed");
    if (!rel.supported)
      return result(bound, "incomplete", "unknown", "membership_dependency", "inspect_grant");
    if (rel.required) return result(bound, "policy_model", "pass", "membership_required");
    const filter = policyGate(t, op, rel.phases.find((p) => !p.required)?.phase ?? "using", uid);
    if (!filter)
      return result(bound, "incomplete", "unknown", "membership_unverified", "inspect_policy");
    return classify(filter, undefined, anonymous, supabase) === "closed"
      ? result(bound, "policy_model", "denied", "policy_closed")
      : result(bound, "policy_model", "review", "membership_not_required", "inspect_policy");
  }
  let outside = false;
  let blocker: string | undefined;
  for (const phase of policyPhases(op)) {
    const gate = policyGate(t, op, phase, uid, facts);
    if (!gate) {
      const closure = supabase && anonymous && !rule && definerSubjectCloses(t, op, phase);
      if (closure) {
        facts.push({
          kind: "proof",
          phase,
          condition: "security_definer_subject_required",
          ...closure,
        });
        return result(bound, "policy_model", "denied", "policy_closed");
      }
      const boundGate = policyGate(t, op, phase, uid, [], "upper");
      const proof = boundGate && classify(boundGate, rule?.predicate, anonymous, supabase);
      if (proof === "within" || proof === "closed") {
        facts.push({ kind: "proof", phase, condition: "necessary_conditions" });
        if (proof === "closed") return result(bound, "policy_model", "denied", "policy_closed");
      } else {
        const links = supabase && !anonymous && !rule && callerLinks(t, op, phase, uid);
        if (links)
          for (const link of links)
            facts.push(
              "direct" in link
                ? {
                    kind: "direct_caller",
                    phase,
                    condition: "subject_match",
                    column: link.column,
                    alternative: links.length > 1,
                  }
                : {
                    kind: "caller_link",
                    phase,
                    condition: link.array_membership ? "array_membership" : "related_caller_bound",
                    alternative: links.length > 1,
                    ...link,
                  },
            );
        else blocker = proof === "budget" ? "analysis_limit" : "unsupported_expression";
      }
      continue;
    }
    const outcome = classify(gate, rule?.predicate, anonymous, supabase);
    if (outcome === "closed") return result(bound, "policy_model", "denied", "policy_closed");
    if (outcome === "budget") blocker = "analysis_limit";
    if (typeof outcome === "object") {
      outside = true;
      if (rule?.predicate && op === "select") {
        const review = result(
          bound,
          "policy_model",
          "review",
          "policy_outside_intent",
          "inspect_policy",
        );
        cases.set(review, {
          table: t,
          gate,
          expected: rule.predicate,
          values: outcome.values,
          anonymous,
        });
        return review;
      }
    }
  }
  if (blocker && !rule) {
    const column = nullableAlternative(t, op);
    if (column) {
      facts.push({ kind: "sufficient_condition", column: column.name, condition: "is_null" });
      return result(bound, "policy_model", "review", "nullable_alternative", "inspect_policy");
    }
  }
  if (blocker)
    return result(
      bound,
      "incomplete",
      "unknown",
      blocker,
      facts.some((f) => f.kind === "dependency") ? "inspect_helper" : "inspect_policy",
    );
  if (outside)
    return result(
      bound,
      "policy_model",
      "review",
      rule ? "policy_outside_intent" : "unbound_access",
      "inspect_policy",
    );
  return result(
    bound,
    "policy_model",
    "pass",
    rule
      ? "intent_proved"
      : facts.some((f) => f.kind === "caller_link")
        ? "related_caller_bound"
        : "caller_bound",
  );
}

function frequencies(codes: readonly string[]) {
  const counts = new Map<string, number>();
  for (const code of codes) counts.set(code, (counts.get(code) ?? 0) + 1);
  return Object.fromEntries([...counts].sort(([a], [b]) => a.localeCompare(b)));
}

const matches = (row: Table, key: { schema: string; table: string }) =>
  key.schema === row.schema && key.table === row.table;

export const analyze = Effect.fn("DbRls.analyze")(function* (
  db: Inventory,
  flags: CheckFlags,
  rules: readonly RuleInput[],
  supabase: boolean,
  defaults: readonly string[],
  examples: readonly ExampleInput[] = [],
) {
  const targets = [...rules, ...examples];
  const wanted = [...new Set(flags.table)].map(qualifiedName);
  const selectedOps = operations.filter(
    (op) => !flags.operation.length || flags.operation.includes(op),
  );
  const roles = flags.role.length
    ? [...new Set(flags.role)]
    : supabase
      ? [...new Set([...gatewayRoles, ...targets.map((r) => r.role)])]
      : db.roles;
  const schemas = flags.schema.length
    ? [...new Set(flags.schema)]
    : flags.table.length
      ? [...new Set(wanted.flatMap((n) => (n ? [n.schema] : [])))]
      : supabase
        ? [...new Set([...defaults, ...targets.map((r) => r.schema)])]
        : db.schemas;
  if (flags.operation.some((op) => !selectedOps.some((x) => x === op)))
    return yield* Effect.fail(
      problem("invalid_operation", "Choose select, insert, update, or delete."),
    );
  if (roles.some((name) => !db.roles.includes(name)))
    return yield* Effect.fail(
      problem("unknown_role", "A selected role does not exist. Check the database and --role."),
    );
  if (flags.schema.some((name) => !db.schemas.includes(name)))
    return yield* Effect.fail(problem("unknown_schema", "A selected schema does not exist."));
  const rows = db.tables.filter(
    (t) =>
      roles.includes(t.role) &&
      schemas.includes(t.schema) &&
      (!wanted.length || wanted.some((n) => n && matches(t, n))),
  );
  if (wanted.some((n) => !n || !rows.some((t) => matches(t, n))))
    return yield* Effect.fail(
      problem(
        "unknown_table",
        "Select an existing schema-qualified table within the specified schemas.",
      ),
    );
  const filtered = !!(
    flags.schema.length ||
    flags.table.length ||
    flags.role.length ||
    flags.operation.length
  );
  if (filtered && !rows.length)
    return yield* Effect.fail(problem("empty_selection", "No tables match the selection."));
  const transitions = [];
  const bound = new Map<Table, Map<Operation, Bound>>();
  for (const rule of rules) {
    const row = db.tables.find((t) => t.role === rule.role && matches(t, rule));
    if (!row)
      return yield* Effect.fail({
        ...problem("unknown_target", "The rule names a missing table or role."),
        path: rule.source.path,
        line: rule.source.line,
      });
    const limit = rule.source.relationship
      ? {
          relationship: yield* bindRelationship(rule.source, row, db, supabase, rule.operation),
        }
      : { predicate: yield* bindIntent(rule.source, row, supabase) };
    for (const name of rule.source.immutable ?? []) {
      const column = row.columns.find((c) => c.name === name);
      if (!column)
        return yield* Effect.fail({
          ...problem("unknown_column", "Unknown column in immutable."),
          path: rule.source.path,
          line: rule.source.line,
        });
      if (rows.includes(row) && selectedOps.includes("update"))
        transitions.push(
          checkTransition(row, column, db.version, supabase, db.uid, limit.relationship),
        );
    }

    const map = bound.get(row) ?? new Map<Operation, Bound>();
    map.set(rule.operation, { source: rule.source, ...limit });
    bound.set(row, map);
  }
  const workflows = [];
  for (const example of examples) {
    const row = db.tables.find((t) => t.role === example.role && matches(t, example));
    const outcome = yield* checkExample(
      example,
      row,
      db.version,
      supabase ? db.uid : null,
      supabase && example.role === "anon",
    );
    if (row && rows.includes(row) && selectedOps.includes(example.operation))
      workflows.push(outcome);
  }
  const cases = new Map<CheckResult, ReadCase>();
  const results = rows.flatMap((row) =>
    selectedOps.map((op) =>
      assess(
        row,
        op,
        supabase ? db.uid : null,
        supabase && row.role === "anon",
        db.version,
        supabase,
        cases,
        bound.get(row)?.get(op),
      ),
    ),
  );
  if (flags.reproduce) yield* reproduceReads(cases, db.version);
  const unknown = results.filter((r) => r.status === "unknown");
  const noGrant = results.filter((r) => r.code === "no_grant").length;
  const coverage = {
    selected: results.length,
    missing_privilege: noGrant,
    policy_closed: results.filter((r) => r.code === "policy_closed").length,
    passed: results.filter((r) => r.status === "pass").length,
    reviews: results.filter((r) => r.status === "review").length,
    violations: results.filter((r) => r.status === "violation").length,
    unknown: unknown.length,
    unknown_reasons: frequencies(unknown.map((r) => r.code)),
    unknown_dependencies: frequencies(
      unknown.flatMap((r) => [
        ...new Set(r.evidence.filter((f) => f.kind === "dependency").map((f) => f.condition)),
      ]),
    ),
    unknown_with_required_row: unknown.filter((r) =>
      r.evidence.some((f) => f.kind === "required_row"),
    ).length,
  };
  yield* Effect.annotateCurrentSpan({
    "rls.checks": results.length,
    "rls.unknown": unknown.length,
  });
  return {
    scope: {
      filtered,
      surface: flags.surface,
      route: "direct_table",
      statement_shape: "operation_only",
      schemas,
      roles,
      operations: selectedOps,
      excluded_roles: db.privileged,
      ...(wanted.length ? { tables: wanted } : {}),
    },
    results,
    examples: workflows,
    transitions,
    dependency_limits: results.flatMap((r) =>
      r.intent?.relationship?.read_only
        ? (r.relationship?.dependencies ?? []).map((d) => ({
            ...d,
            for: r.key,
            property: "no_write_grants",
            status: d.writes.length ? "violation" : "pass",
          }))
        : [],
    ),
    coverage,
    outside_rls: rows
      .filter((r) => r.usage && (r.truncate || r.references))
      .map((r) => ({
        schema: r.schema,
        table: r.table,
        role: r.role,
        privileges: [...(r.truncate ? ["TRUNCATE"] : []), ...(r.references ? ["REFERENCES"] : [])],
      })),
    memberships: db.memberships.filter((m) => roles.includes(m.role)),
    default_acl_entries: db.defaults.filter((d) => d.schema === null || schemas.includes(d.schema)),
    other_routes: db.routes
      .filter((r) => roles.includes(r.role) && schemas.includes(r.schema))
      .map((r) =>
        inspectRoute(
          r,
          db,
          results,
          flags.surface === "database",
          selectedOps.length === 1 && selectedOps[0] === "select",
        ),
      ),
  };
});
