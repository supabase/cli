import { Effect, Option } from "effect";
import { CLI_VERSION } from "../../../shared/cli/version.ts";
import { CommandSettings } from "../../../config/command-settings.service.ts";
import { DbConnection } from "../../../command-internal/db-connection.service.ts";
import { DbConfigResolver } from "../../../command-internal/db-config.service.ts";
import { DnsResolverFlag, OutputFlag } from "../../../command-internal/global-flags.ts";
import { unsupportedOutputFlagMessage } from "../../../command-internal/output-formats.ts";
import { resolveTarget } from "../../../command-internal/target/resolve-target.ts";
import { Output } from "../../../shared/output/output.service.ts";
import { ProcessControl } from "../../../shared/runtime/process-control.service.ts";
import { TelemetryState } from "../../../telemetry/telemetry-state.service.ts";
import { resolveSnapshot } from "./baseline.ts";
import { snapshots } from "./snapshot.ts";
import { analyze, type CheckResult } from "./analyze.ts";
import { inspectCatalog } from "./catalog.ts";
import { qualifiedName, readIntent, problem, type Problem } from "./intent.ts";
import { gatewayAssumptions, gatewayRoles } from "./supabase.ts";
import type { CheckFlags } from "./check.command.ts";

const run = Effect.fn("db.rls.check.run")(function* (flags: CheckFlags) {
  if (Option.isSome(yield* OutputFlag))
    return yield* Effect.fail(
      problem("unsupported_format", unsupportedOutputFlagMessage("db rls check")),
    );
  const remote = Option.getOrUndefined(flags.remote);
  const directOnly = problem(
    "unsupported_target",
    "Use the local stack or --remote=<postgres-url>. Linked logins can change the database.",
  );
  if (flags.linked || Option.isSome(flags.projectRef) || (remote && remote._tag !== "DbUrl"))
    return yield* Effect.fail(directOnly);
  const settings = yield* CommandSettings;
  const base = Option.isSome(flags.base)
    ? yield* resolveSnapshot(settings.workdir, flags.base.value, false)
    : undefined;
  const snapshot = Option.isSome(flags.snapshot)
    ? yield* resolveSnapshot(settings.workdir, flags.snapshot.value, true)
    : undefined;
  const intent = yield* readIntent(settings.workdir, flags.intent);
  const targets = [...intent.rules, ...intent.examples];
  const related = intent.rules.flatMap((r) => {
    const rel = r.source.relationship;
    return rel
      ? [rel.table, rel.via?.table].flatMap((name) => {
          const target = name && qualifiedName(name);
          return target ? [target.schema] : [];
        })
      : [];
  });
  const target = yield* resolveTarget(flags).pipe(
    Effect.mapError(() => problem("invalid_target", "Check your database target flags.")),
  );
  if (target.kind === "linked") return yield* Effect.fail(directOnly);
  const dnsResolver = yield* DnsResolverFlag;
  const resolver = yield* DbConfigResolver;
  const cfg = yield* resolver
    .resolveConnection({
      target,
      dnsResolver,
      password: Option.none(),
      networkBanRemoval: Option.none(),
      resolveVaultSecrets: false,
      dryRun: true,
    })
    .pipe(
      Effect.mapError(() =>
        problem(
          "connection_config",
          "Cannot resolve the database. Check the project and connection settings.",
        ),
      ),
    );
  const supabase =
    Option.getOrElse(flags.identity, () => (target.kind === "local" ? "supabase" : "postgres")) ===
    "supabase";
  if (intent.identities.length && (!supabase || base || snapshot))
    return yield* Effect.fail(
      problem(
        "invalid_identity_contract",
        "Identity contracts require the Supabase profile and cannot be used with base or snapshot comparisons.",
      ),
    );
  const defaults = cfg.exposedSchemas ?? ["public"];
  const roles = supabase && !flags.role.length ? gatewayRoles : flags.role;
  const schemas = flags.schema.length
    ? flags.schema
    : supabase && !flags.table.length
      ? defaults
      : [];
  const db = yield* Effect.scoped(
    Effect.gen(function* () {
      const connection = yield* DbConnection;
      const session = yield* connection
        .connect(cfg.conn, { dnsResolver, isLocal: cfg.isLocal })
        .pipe(
          Effect.mapError(() =>
            problem(
              "connection_failed",
              "Could not connect to Postgres. Check that the selected database is running.",
            ),
          ),
        );
      return yield* inspectCatalog(
        session,
        roles.length ? [...new Set([...roles, ...targets.map((r) => r.role)])] : [],
        schemas.length
          ? [...new Set([...schemas, ...related, ...targets.map((r) => r.schema)])]
          : [],
        targets.map((r) => r.role),
        supabase,
        flags.surface === "database",
        intent.identities,
      ).pipe(
        Effect.mapError(() =>
          problem(
            "catalog_failed",
            "Could not read the Postgres catalog. Check the server version and catalog permissions.",
          ),
        ),
      );
    }),
  );
  if (db.invalidIdentity)
    return yield* Effect.fail(
      problem(
        "invalid_identity_contract",
        "Each identity needs an existing role and one unambiguous schema-qualified function with no arguments returning text.",
      ),
    );
  const report = yield* analyze(db, flags, intent.rules, supabase, defaults, intent.examples);
  const revisions = { base: base?.revision ?? null, snapshot: snapshot?.revision ?? null };
  const changes = yield* snapshots(
    {
      ...flags,
      base: Option.fromNullishOr(base?.file),
      snapshot: Option.fromNullishOr(snapshot?.file),
    },
    db,
    report,
    supabase,
    intent.examples,
    revisions,
  );
  const results = [
    ...report.results,
    ...report.examples,
    ...report.transitions,
    ...report.dependency_limits,
    ...report.other_routes.filter((r) => r.status !== "unchecked"),
    ...changes,
  ];
  const exit_code = results.some((r) => r.status === "review" || r.status === "violation")
    ? 1
    : !report.results.length || results.some((r) => r.status === "unknown")
      ? 2
      : 0;
  return {
    schema_version: 1,
    cli_version: CLI_VERSION,
    exit_code,
    target: { kind: target.kind, profile: supabase ? "supabase" : "postgres", name: db.database },
    api_exposure:
      target.kind === "local" && cfg.exposedSchemas
        ? { schemas: cfg.exposedSchemas, source: "local_config", gateway: "unverified" }
        : null,
    identity_source: Option.isSome(flags.identity) ? "explicit" : "connection_default",
    postgres_version: db.version,
    intent_file: intent.file,
    assumptions: [
      "stable_catalog",
      "fixed_effective_role",
      "standard_postgres_semantics",
      ...(supabase ? gatewayAssumptions : []),
      ...intent.identities.map(
        (identity) =>
          `identity:${identity.role}:${identity.schema}.${identity.routine}:assume=null`,
      ),
    ],
    revisions,
    base: Option.getOrNull(flags.base),
    snapshot: Option.getOrNull(flags.snapshot),
    changes,
    ...report,
  };
});

const safe = (s: string) => JSON.stringify(s).slice(1, -1);
const messages: Record<string, string> = {
  helper_argument: "Cannot establish an argument type.",
  helper_cycle: "The function call chain is recursive.",
  helper_defaults: "The call omits a defaulted argument.",
  helper_overload: "Cannot resolve one schema-qualified signature.",
  helper_permission: "The role lacks schema usage or function execution privileges.",
  helper_cte: "The checker cannot fully evaluate this WITH query.",
  nested_body: "The nested function body is outside the supported expressions.",
  helper_limit: "Helper analysis reached its size or depth limit.",
  security_definer: "SECURITY DEFINER",
  unverified_array_origin:
    "Cannot prove every returned array element comes from a caller-bound row. Check early returns, alternate identities and array filters.",
  membership_required: "Every admitted row requires the declared membership.",
  membership_dependency:
    "A relationship dependency needs privileges or an unsupported inner policy.",
  membership_unverified: "Cannot establish the declared membership across the applicable policies.",
  membership_not_required: "The supported row conditions do not require the declared membership.",
  write_effects: "A trigger, generated column, partition or rewrite may change the stored value.",
  no_column_update: "The role has no UPDATE grant for this column.",
  membership_not_immutable:
    "Membership on both rows does not require the same key. Check whether a caller can belong to two teams.",
  same_value_required: "The old and proposed values must be identical.",
  reassignment_not_excluded:
    "The old and proposed row conditions do not establish that the value stays the same.",
  different_execution_role: "Base privileges or policies use a different role.",
  missing_base_check: "Include the underlying table and its SELECT check.",
  unsupported_projection: "The source query is outside the supported projection model.",
  unsupported_route: "The checker cannot establish a read limit for this route.",
  using_filtered: "The row fails USING.",
  select_filtered: "The original row fails the additional SELECT policy.",
  select_check_rejected: "The proposed row fails the additional SELECT policy.",
  with_check_rejected: "The proposed row fails WITH CHECK.",
  missing_example_value: "Supply every column referenced by the policy.",
  missing_statement_privilege: "Check column grants for projections, filters and RETURNING.",
  no_grant: "The role lacks a required privilege.",
  policy_closed: "No row can satisfy the applicable policies.",
  nullable_alternative:
    "A NULL value can satisfy the policy without a caller match. Check whether that exception is intended.",
  unbound_access: "The policy model admits a row without a caller match.",
  related_caller_bound:
    "Every admitting path requires a caller match. Confirm the referenced relationships and their sources.",
  caller_bound:
    "The policy requires a caller match. Confirm that the matching column identifies the intended owner.",
  intent_proved: "Every row admitted by the policies satisfies the rule.",
  policy_outside_intent: "The policy model admits a row outside the rule.",
  fixture_limit: "The run reached its limit of 32 synthetic examples.",
  column_grant_outside_intent: "The role has column privileges outside the rule.",
  rls_disabled: "The role has a grant and RLS is off.",
  rls_bypassed: "RLS does not apply to this role.",
  unsupported_postgres: "Policy analysis requires Postgres 17.",
  policy_rewrite_unavailable:
    "PostgreSQL could not verify the effective policies for this operation.",
  unsupported_expression: "A policy uses an unsupported expression or an unverified helper.",
  foreign_table: "Foreign table access depends on the remote server.",
  analysis_limit: "The policy exceeds the analysis budget.",
  rewrite_rules: "A rewrite rule may redirect this operation.",
  inspect_helper: "Check the referenced functions and test which rows they admit.",
  inspect_policy: "Check the policy conditions and the roles they apply to.",
  inspect_grant: "Check table, column, inherited and PUBLIC grants.",
  inspect_role: "Check ownership, FORCE ROW LEVEL SECURITY and BYPASSRLS.",
  inspect_table: "Inspect the table's row security settings and grants.",
  inspect_version: "Check the server version.",
  docker_or_image_unavailable:
    "Could not run local Docker with the cached postgres:17-alpine image.",
  unsupported_fixture: "The schema or request cannot be reproduced by this fixture.",
  postgres_version_mismatch: "The local image and source server versions differ.",
  read_unconfirmed: "The fixture did not confirm the read.",
};
const label = (code: string) => messages[code] ?? code.replaceAll("_", " ");

function describe(r: CheckResult) {
  const { schema, table, role, operation } = r.key;
  const columns = r.evidence.flatMap((f) =>
    f.condition === "granted" && f.column ? [f.column] : [],
  );
  const projection = columns.length ? `(${columns.join(", ")})` : "";
  const lines = [
    `${r.status.toUpperCase()}  ${schema}.${table} · ${role} · ${operation.toUpperCase()}${projection}`,
    `  ${label(r.code)}`,
  ];
  if (r.intent)
    lines.push(`  Expected  ${r.intent.predicate}  (${r.intent.path}:${r.intent.line})`);
  for (const d of r.relationship?.dependencies ?? [])
    lines.push(
      `  Depends on  ${d.schema}.${d.table} · ${d.rls ? "RLS applies" : "no RLS enforcement"} · write privileges  ${d.writes.join(", ") || "none"}`,
    );
  for (const grant of r.grant_sources)
    lines.push(`  Grant  ${grant.source} · ${grant.grantee} · ${grant.column ?? "table"}`);
  for (const f of r.evidence) {
    for (const fn of f.identity_assumptions ?? [])
      lines.push(
        `  Conditional on ${fn} returning NULL for ${role}, including inside owner-run functions.`,
      );
    if (f.kind === "policy") {
      const condition =
        f.condition === "always_true"
          ? "always true"
          : f.condition === "subject_match"
            ? `${f.column} matches the request subject`
            : f.condition === "role_match"
              ? `${f.column} matches the database role`
              : f.condition === "is_true"
                ? `${f.column} is true`
                : label(f.condition);
      lines.push(
        `  ${f.name} (${f.mode} ${f.phase === "check" ? "WITH CHECK" : "USING"})  ${condition}`,
      );
    } else if (f.kind === "sufficient_condition") {
      lines.push(
        `  ${f.column} IS NULL is sufficient in every applicable policy phase. Row existence and statement success are unverified.`,
      );
    } else if (f.kind === "proof") {
      lines.push(
        f.condition === "security_definer_subject_required"
          ? "  The SECURITY DEFINER helper requires a request subject. Anonymous requests have none."
          : `  ${f.phase === "check" ? "WITH CHECK" : "USING"}  The known conditions prove the limit even if the remaining checks allow every row.`,
      );
    } else if (f.kind === "direct_caller") {
      lines.push(
        `  ${f.phase === "check" ? "WITH CHECK" : "USING"}  ${f.alternative ? "Alternative · " : ""}${f.column} matches the request subject.`,
      );
    } else if (f.kind === "caller_link") {
      lines.push(
        `  ${f.phase === "check" ? "WITH CHECK" : "USING"}  ${f.alternative ? "Alternative · " : ""}${f.schema}.${f.table}.${f.subject} must match the request subject${f.default_subject ? " (function default)" : ""}. ${f.key} is linked to ${f.column}${f.via_lookup ? " through a lookup" : f.array_membership ? " by array membership" : ""}${f.security_definer ? " through a SECURITY DEFINER helper. The owner may have additional row restrictions" : ""}.`,
      );
    } else if (f.kind === "required_row") {
      lines.push(
        `  ${f.phase === "check" ? "WITH CHECK" : "USING"} requires a row from ${f.schema}.${f.table}. This alone cannot establish a caller match.`,
      );
    } else if (f.kind === "dependency")
      lines.push(
        `  References  ${[f.name ?? "", ...(f.via ?? [])].join(" → ")}  ${label(f.condition)}`,
      );
    else if (f.kind === "model_example")
      lines.push(
        "  Model example  A synthetic reader read a row outside the rule under the reconstructed policy. The original policy remains untested.",
      );
    else if (f.kind === "confirmation_unknown")
      lines.push(`  Confirmation unknown  ${label(f.condition)}`);
    else if (f.condition === "outside_limit") lines.push(`  Extra column grant  ${f.column}`);
    else if (f.condition === "no_schema_usage") lines.push("  Missing USAGE on the schema.");
  }
  if (r.evidence.filter((f) => f.mode === "permissive" && f.phase === "using").length > 1)
    lines.push(
      "  Permissive USING policies combine with OR. All restrictive conditions must also hold.",
    );
  if (r.next_action !== "none") lines.push(`  Next  ${label(r.next_action)}`);
  return lines.map(safe).join("\n");
}

const failure = (error: Problem) => ({
  schema_version: 1,
  cli_version: CLI_VERSION,
  exit_code: 3,
  target: null,
  scope: null,
  coverage: null,
  intent_file: error.path ?? null,
  results: [],
  other_routes: [],
  assumptions: [],
  errors: [error],
});
export const check = Effect.fn("db.rls.check")(function* (flags: CheckFlags) {
  const output = yield* Output;
  const control = yield* ProcessControl;
  const telemetry = yield* TelemetryState;
  yield* Effect.gen(function* () {
    const report = yield* run(flags).pipe(
      Effect.match({ onFailure: failure, onSuccess: (r) => ({ ...r, errors: [] }) }),
    );
    if (output.format !== "text") yield* output.result(report);
    else if (!report.scope) {
      for (const e of report.errors)
        yield* output.raw(
          safe(
            [[e.path, e.line, e.column].filter(Boolean).join(":"), e.code, e.message]
              .filter(Boolean)
              .join("  "),
          ) + "\n",
          "stderr",
        );
    } else {
      const { scope, results } = report;
      const details = results.filter((r) => scope.filtered || r.status !== "denied");
      const c = report.coverage;
      const dependencies = Object.entries(c.unknown_dependencies)
        .sort(([, a], [, b]) => b - a)
        .map(([code, n]) => `${code.replaceAll("_", " ")} (${n})`);
      const counts = [
        `${c.passed} pass`,
        `${c.missing_privilege + c.policy_closed} denied (${c.missing_privilege} missing privilege, ${c.policy_closed} closed by policy)`,
        `${c.reviews} review`,
        `${c.violations} violation`,
        `${c.unknown} unknown`,
      ];
      const lines = [
        safe(
          `${report.target.profile} · ${report.target.name} · ${scope.schemas.join(", ")} · ${scope.roles.join(", ")}`,
        ),
        safe(
          `Intent  ${report.intent_file ?? "default checks"} · Assumes ${report.assumptions.map((a) => (a.startsWith("identity:") ? a : a.replaceAll("_", " "))).join(", ")}`,
        ),
        ...details.map(describe),
        ...report.transitions.map((t) =>
          safe(
            `${t.status.toUpperCase()}  Immutable  ${t.key.schema}.${t.key.table}.${t.column} · ${t.key.role} · ${label(t.code)}`,
          ),
        ),
        ...report.dependency_limits.map((d) =>
          safe(
            `${d.status.toUpperCase()}  Read-only dependency  ${d.schema}.${d.table} · ${d.role} · write grants  ${d.writes.join(", ") || "none"}`,
          ),
        ),
        ...(report.snapshot ? [safe(`Saved sensitive snapshot  ${report.snapshot}`)] : []),
        ...(report.base
          ? [
              safe(
                `Compared with ${report.base}${report.revisions.base ? " (" + report.revisions.base + ")" : ""} · ${report.changes.length} changes or unresolved comparisons`,
              ),
            ]
          : []),
        ...report.changes.map((c) =>
          safe(
            [
              c.status.toUpperCase(),
              c.kind,
              "phase" in c ? c.phase : "",
              "direction" in c ? c.direction : "",
              c.key ? `${c.key.schema}.${c.key.table} · ${c.key.role} · ${c.key.operation}` : "",
              "item" in c ? c.item : "",
              c.added?.length ? "added " + c.added.join(", ") : "",
              c.removed?.length ? "removed " + c.removed.join(", ") : "",
              c.previous_check ? "previous rule " + label(c.previous_check) : "",
            ]
              .filter(Boolean)
              .join("  "),
          ),
        ),
        ...report.examples.map((e) =>
          safe(
            `${e.status.toUpperCase()}  Example ${e.name} · expected ${e.expected}, modeled ${e.observed} · ${label(e.code)} (${e.path}:${e.line})`,
          ),
        ),
        ...(scope.excluded_roles.length
          ? [safe("Excluded privileged roles  " + scope.excluded_roles.join(", "))]
          : []),
        ...report.outside_rls.map((r) =>
          safe(`Outside RLS  ${r.schema}.${r.table} · ${r.role} · ${r.privileges.join(", ")}`),
        ),
        ...report.other_routes.map((r) =>
          safe(
            `${r.status === "unchecked" ? "Unchecked" : r.status.toUpperCase()} ${r.kind} ${r.name} · ${r.role} · policy role ${r.policy_role} · current_user ${r.current_user} · ${label(r.code)}`,
          ),
        ),
        ...(dependencies.length
          ? [`Dependencies in unknown checks  ${dependencies.join(" · ")}`]
          : []),
        ...(c.unknown_with_required_row
          ? [`Unknown checks requiring a related row  ${c.unknown_with_required_row}`]
          : []),
        results.length
          ? "Direct operations  " + counts.join(" · ")
          : "No eligible tables. Check the role and schema selection.",
        `${scope.surface === "direct" ? "Direct table policies and grants only" : "Database routes · API exposure unverified"} · source statements never executed${scope.filtered ? " (filtered)" : ""} · ${report.other_routes.length} other routes`,
      ];
      yield* output.raw(lines.join("\n") + "\n");
    }
    yield* control.setExitCode(report.exit_code);
  }).pipe(Effect.ensuring(telemetry.flush));
});
