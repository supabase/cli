import { Effect, FileSystem, Option, Schema } from "effect";
import { CLI_VERSION } from "../../../shared/cli/version.ts";
import { operations, type Inventory, type Table } from "./catalog.ts";
import type { analyze, CheckResult } from "./analyze.ts";
import type { CheckFlags } from "./check.command.ts";
import { bindIntent, problem, type ExampleInput } from "./intent.ts";
import { policyGate } from "./policy.ts";
import { atoms, evaluate, type Predicate, type Truth } from "./predicate.ts";

const strings = Schema.Array(Schema.String);
const Filter = Schema.Struct({ inputs: strings, bits: Schema.String });
type Filter = typeof Filter.Type;
const Entry = Schema.Struct({
  key: Schema.Struct({
    schema: Schema.String,
    table: Schema.String,
    role: Schema.String,
    operation: Schema.Literals(operations),
  }),
  grants: strings,
  context: Schema.String,
  intent: Schema.NullOr(Schema.String),
  limit: Schema.NullOr(Filter),
  columns: Schema.NullOr(strings),
  using: Schema.NullOr(Filter),
  check: Schema.NullOr(Filter),
});
type Entry = typeof Entry.Type;
const Snapshot = Schema.Struct({
  cli_version: Schema.String,
  format: Schema.Literal("rls-check/1"),
  profile: Schema.String,
  revision: Schema.NullOr(Schema.String),
  version: Schema.Int,
  scope: Schema.String,
  routes: strings,
  examples: strings,
  entries: Schema.Array(Entry),
});
type Snapshot = typeof Snapshot.Type;
type Report = Effect.Success<ReturnType<typeof analyze>>;
const logical = (key: Entry["key"]) =>
  JSON.stringify([key.schema, key.table, key.role, key.operation]);
const domain = [false, true, null];

function encode(gate: Predicate | undefined, anon: boolean): Filter | null {
  if (!gate) return null;
  const inputs = new Map(atoms(gate).map((c) => [JSON.stringify([c.name, c.type]), c.num]));
  if (inputs.size > 9) return null;
  const values = new Map<number, Truth>();
  let bits = "";
  for (let i = 0; i < 3 ** inputs.size; i++) {
    let n = i;
    for (const id of inputs.values()) {
      values.set(id, domain[n % 3] ?? null);
      n = Math.floor(n / 3);
    }
    bits += evaluate(gate, values, anon) === true ? "1" : "0";
  }
  return { inputs: [...inputs.keys()], bits };
}

function entry(
  t: Table,
  r: CheckResult,
  db: Inventory,
  supabase: boolean,
  limit: Filter | null,
): Entry {
  const { operation: op, role } = r.key;
  const grants = !t.usage
    ? []
    : op === "delete"
      ? t.delete
        ? ["DELETE"]
        : []
      : t.columns
          .filter((c) => c[op])
          .map((c) => c.name)
          .sort();
  const skipped = !grants.length;
  const bypass = !t.enabled || t.bypass || (t.owner && !t.forced);
  const filter = (phase: "using" | "check") => {
    if (skipped || (phase === "using" ? op === "insert" : op === "select" || op === "delete"))
      return { inputs: [], bits: "0" };
    if (t.rewrite || t.kind === "f" || db.version < 170000 || db.version >= 180000) return null;
    if (bypass) return { inputs: [], bits: "1" };
    return encode(policyGate(t, op, phase, supabase ? db.uid : null), supabase && role === "anon");
  };
  return {
    key: r.key,
    grants,
    context: JSON.stringify([
      t.kind,
      t.usage,
      t.enabled,
      t.owner,
      t.forced,
      t.bypass,
      t.complex,
      t.mutates,
      t.rewrite,
      t.canCallUid,
      t[op],
      t.columns
        .map((c) => JSON.stringify([c.name, c.type < 16384 ? c.type : "custom", c.required]))
        .sort(),
    ]),
    limit,
    columns: r.intent?.columns ?? null,
    intent: r.intent
      ? JSON.stringify([
          r.intent.predicate,
          r.intent.columns ?? null,
          r.intent.relationship ?? null,
          r.intent.immutable ?? null,
        ])
      : null,
    using: filter("using"),
    check: filter("check"),
  };
}
const direction = (added: boolean, removed: boolean) =>
  added ? (removed ? "mixed" : "expanded") : removed ? "restricted" : "unchanged";
function compareFilters(a: Filter | null, b: Filter | null) {
  if (!a || !b) return "unknown";
  const inputs = [...new Set([...a.inputs, ...b.inputs])];
  if (inputs.length > 9) return "unknown";
  const project = (filter: Filter) => {
    const places = filter.inputs.map((k) => 3 ** inputs.indexOf(k));
    return (index: number) =>
      filter.bits[places.reduceRight((n, p) => 3 * n + (Math.floor(index / p) % 3), 0)] === "1";
  };
  const before = project(a),
    after = project(b);
  let added = false,
    removed = false;
  for (let i = 0; i < 3 ** inputs.length; i++) {
    const x = before(i),
      y = after(i);
    if (x && !y) removed = true;
    if (y && !x) added = true;
  }
  return direction(added, removed);
}

function checkPrevious(previous: Entry, next: Entry, sameModel: boolean) {
  if (!previous.intent) return null;
  if (!sameModel) return "unknown";
  if (!next.grants.length) return "no_grant";
  if (previous.columns && next.grants.some((c) => !previous.columns?.includes(c)))
    return "column_grant_outside_intent";
  const checks = [next.using, next.check].map((f) => compareFilters(previous.limit, f));
  if (checks.includes("unknown")) return "unknown";
  return checks.includes("expanded") || checks.includes("mixed")
    ? "policy_outside_intent"
    : "within_previous_limit";
}
function compare(base: Snapshot, current: Snapshot) {
  const changes = [];
  const sameModel = base.profile === current.profile && base.version === current.version;
  if (!sameModel) changes.push({ kind: "identity_or_version", status: "unknown" });
  if (base.scope !== current.scope) changes.push({ kind: "scope", status: "review" });
  for (const kind of ["routes", "examples"] as const) {
    const old = new Set(base[kind]),
      next = new Set(current[kind]);
    for (const item of old)
      if (!next.has(item)) changes.push({ kind, status: "review", direction: "removed", item });
    for (const item of next)
      if (!old.has(item)) changes.push({ kind, status: "review", direction: "added", item });
  }
  const prior = new Map(base.entries.map((e) => [logical(e.key), e]));
  for (const e of current.entries) {
    const key = e.key;
    const old = prior.get(logical(key));
    if (!old) {
      changes.push({ kind: "operation", key, status: "review", direction: "added" });
      continue;
    }
    prior.delete(logical(key));
    if (old.intent !== e.intent)
      changes.push({
        kind: "intent",
        key,
        status: "review",
        previous: old.intent,
        previous_check: checkPrevious(old, e, sameModel),
        current: e.intent,
      });
    if (old.context !== e.context) changes.push({ kind: "context", key, status: "review" });
    const added = e.grants.filter((g) => !old.grants.includes(g)),
      removed = old.grants.filter((g) => !e.grants.includes(g));
    if (added.length || removed.length)
      changes.push({
        kind: "grants",
        key,
        status: "review",
        added,
        removed,
        direction: direction(!!added.length, !!removed.length),
      });
    if (!old.grants.length || !e.grants.length) continue;
    for (const phase of ["using", "check"] as const) {
      const change = sameModel ? compareFilters(old[phase], e[phase]) : "unknown";
      if (change !== "unchanged")
        changes.push({
          kind: "policy",
          phase,
          key,
          status: change === "unknown" ? "unknown" : "review",
          direction: change,
        });
    }
  }
  for (const e of prior.values())
    changes.push({ kind: "operation", key: e.key, status: "review", direction: "removed" });
  return changes;
}
export const snapshots = Effect.fn("DbRls.snapshots")(function* (
  flags: CheckFlags,
  db: Inventory,
  report: Report,
  supabase: boolean,
  examples: readonly ExampleInput[],
  revisions: { base: string | null; snapshot: string | null } = { base: null, snapshot: null },
) {
  if (Option.isNone(flags.base) && Option.isNone(flags.snapshot)) return [];
  const fs = yield* FileSystem.FileSystem;
  const { scope } = report;
  const entries: Entry[] = [];
  const tables = new Map(db.tables.map((t) => [JSON.stringify([t.schema, t.table, t.role]), t]));
  for (const r of report.results) {
    const { schema, table, role } = r.key;
    const t = tables.get(JSON.stringify([schema, table, role]));
    if (!t) return yield* Effect.fail(problem("snapshot_target", "Cannot match a selected table."));
    const limit =
      r.intent && !r.intent.relationship
        ? encode(yield* bindIntent(r.intent, t, supabase), supabase && role === "anon")
        : null;
    entries.push(entry(t, r, db, supabase, limit));
  }
  const current: Snapshot = {
    format: "rls-check/1",
    cli_version: CLI_VERSION,
    revision: revisions.snapshot,
    profile: supabase ? "supabase" : "postgres",
    version: db.version,
    scope: JSON.stringify([
      scope.filtered,
      scope.surface,
      [...scope.schemas].sort(),
      [...scope.roles].sort(),
      scope.operations,
      [...scope.excluded_roles].sort(),
      report.outside_rls,
      report.dependency_limits,
      report.transitions,
      report.memberships,
      report.default_acl_entries,
    ]),
    entries,
    routes: report.other_routes.map((r) => JSON.stringify(r)),
    examples: examples.map(({ line: _line, path: _path, ...rest }) => JSON.stringify(rest)),
  };
  let changes: ReturnType<typeof compare> = [];
  if (Option.isSome(flags.base)) {
    const invalid = () =>
      problem(
        "invalid_base",
        revisions.base
          ? `No compatible snapshot for ${revisions.base}. Prepare that commit independently and run --snapshot @HEAD there.`
          : "Provide a readable, compatible --base snapshot created with --snapshot.",
      );
    const base = yield* fs
      .readFileString(flags.base.value)
      .pipe(
        Effect.flatMap(Schema.decodeEffect(Schema.fromJsonString(Snapshot))),
        Effect.mapError(invalid),
      );
    const keys = new Set(base.entries.map((e) => logical(e.key)));
    if (
      (revisions.base !== null && base.revision !== revisions.base) ||
      keys.size !== base.entries.length ||
      base.entries.some((e) =>
        [e.using, e.check, e.limit].some(
          (f) =>
            f &&
            (f.inputs.length > 9 ||
              new Set(f.inputs).size !== f.inputs.length ||
              f.bits.length !== 3 ** f.inputs.length ||
              /[^01]/.test(f.bits)),
        ),
      )
    )
      return yield* Effect.fail(invalid());
    changes = compare(base, current);
  }
  if (Option.isSome(flags.snapshot)) {
    yield* fs
      .writeFileString(flags.snapshot.value, JSON.stringify(current), { flag: "wx", mode: 0o600 })
      .pipe(
        Effect.mapError(() =>
          problem(
            "snapshot_write_error",
            "Choose a new writable --snapshot file. Existing files are never overwritten.",
          ),
        ),
      );
  }
  yield* Effect.annotateCurrentSpan({
    "rls.snapshot.entries": entries.length,
    "rls.snapshot.changes": changes.length,
  });
  return changes;
});
