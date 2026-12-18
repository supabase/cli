import type { Node as SqlNode, SelectStmt } from "@libpg-query/parser";
import type { HelperPlan } from "./binding.ts";
import { bindHelpers, sqlName, parameter } from "./binding.ts";
import { requiredRow } from "./required-row.ts";
import { inlineCte, isPlainSelect } from "./cte.ts";
import { parseReturn } from "./plpgsql.ts";
import { prepareLinks } from "./link-inputs.ts";
import { readsSubject } from "./supabase.ts";
import { prepareDefiners } from "./definer.ts";
import { prepareArrayProofs } from "./array-proofs.ts";
import { Effect } from "effect";
import type { Source } from "./intent.ts";
import type { Column, Inventory, Helper, HelperLookup, Table } from "./catalog.ts";
import { constant, negate, type Predicate } from "./predicate.ts";
import type { Postgres } from "./postgres.ts";

function singleTarget(stmt: SelectStmt | undefined) {
  if (
    !stmt ||
    !isPlainSelect(stmt) ||
    stmt.withClause ||
    stmt.fromClause ||
    stmt.targetList?.length !== 1
  )
    return undefined;
  const target = stmt.targetList[0];
  return target && "ResTarget" in target ? target.ResTarget.val : undefined;
}

export const prepareHelpers = Effect.fn("DbRls.prepareHelpers")(function* (
  db: Inventory,
  load: HelperLookup,
  pg?: Postgres,
  identities: readonly import("./intent.ts").IdentityContract[] = [],
) {
  if (db.version < 170000 || db.version >= 180000) return db;
  if (
    !db.tables.some((t) =>
      t.policies.some((p) =>
        p.helpers.some((h) => h.source || h.lookupSource || h.definerSource || h.arraySource),
      ),
    )
  )
    return db;
  const parser = yield* Effect.tryPromise(() => import("@libpg-query/parser")).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  if (!parser) return db;
  const ready = yield* Effect.tryPromise(() => parser.loadModule()).pipe(
    Effect.as(true),
    Effect.orElseSucceed(() => false),
  );
  if (!ready) return db;
  const subjects = new Set<number>();
  const parse = Effect.fnUntraced(function* (helper: Helper) {
    const source = helper.source;
    if (!source || source.includes("\0")) return undefined;
    const stmt = yield* Effect.try(() => {
      if (helper.language === "sql") return parser.parseSync(source);
      if (helper.language !== "plpgsql") return undefined;
      const body = parseReturn(parser, source);
      if (!body) return undefined;
      if (helper.returns === 2950) {
        if (readsSubject(parser, body)) subjects.add(helper.oid);
        return undefined;
      }
      // DECLARE can introduce aliases that are absent from the returned datum list.
      if (body.locals.length || !/^\s*begin\b/i.test(source) || helper.names.includes("found"))
        return undefined;
      return parser.parseSync(`select ${body.query}`);
    }).pipe(Effect.orElseSucceed(() => undefined));
    const root = stmt?.stmts?.[0]?.stmt;
    if (!root || stmt?.stmts?.length !== 1 || !("SelectStmt" in root)) return undefined;
    if (root.SelectStmt.withClause) return inlineCte(root.SelectStmt, helper) ?? root;
    return singleTarget(root.SelectStmt);
  });
  const roles = yield* bindHelpers(db.tables, load, parse, pg);
  const definers = yield* prepareDefiners(db.tables, load, parser, pg);
  const links = yield* prepareLinks(db.tables, roles, load, parser);
  const arrays = yield* prepareArrayProofs(db.tables, load, parser, pg, identities);
  return {
    ...db,
    tables: db.tables.map((t) => ({
      ...t,
      ...(links ? { links } : {}),
      helpers: roles.get(t.role) ?? new Map<number, HelperPlan>(),
      ...(definers.has(t.role) ? { definerProofs: definers.get(t.role) } : {}),
      ...(arrays.has(t.role) ? { arrayProofs: arrays.get(t.role) } : {}),
      subjects: new Set(
        t.policies.flatMap((p) =>
          p.helpers.filter((h) => h.source && subjects.has(h.oid)).map((h) => h.oid),
        ),
      ),
    })),
  };
});

export function helperRow(plan: HelperPlan | undefined) {
  for (let i = 0; plan && i <= 8; i++) {
    if (!plan.helper.stable || plan.blocker !== "helper_cte") return undefined;
    if ("SelectStmt" in plan.expr) return requiredRow(plan.expr.SelectStmt);
    if (!("FuncCall" in plan.expr)) return undefined;
    plan = plan.calls.get(plan.expr);
  }
  return undefined;
}

export function helperCondition(helper: Helper, plan?: HelperPlan) {
  if (helper.reason) return helper.reason;
  if (!plan) return helper.source ? "unresolved_body" : "helper";
  if (plan.blocker) return plan.blocker;
  const { expr } = plan;
  if ("FuncCall" in expr)
    return expr.FuncCall.args?.some((arg) => "SubLink" in arg)
      ? "delegated_lookup"
      : "delegated_call";
  if ("SubLink" in expr) return "relational_expression";
  return "helper";
}

function reference(n: SqlNode | undefined, alias: string, column: string) {
  const fields = n && "ColumnRef" in n ? n.ColumnRef.fields : undefined;
  return fields?.length === 2 && sqlName(fields[0]) === alias && sqlName(fields[1]) === column;
}

function equality(
  n: SqlNode | undefined,
  alias: string,
  column: string,
  match: (v: SqlNode | undefined) => boolean,
) {
  if (!n || !("A_Expr" in n)) return false;
  const { kind, name, lexpr, rexpr } = n.A_Expr;
  return (
    kind === "AEXPR_OP" &&
    name?.length === 1 &&
    sqlName(name[0]) === "=" &&
    ((reference(lexpr, alias, column) && match(rexpr)) ||
      (reference(rexpr, alias, column) && match(lexpr)))
  );
}

function lookup(
  n: SqlNode | undefined,
  table: Table,
  helper: Helper,
  kind: "EXISTS_SUBLINK" | "EXPR_SUBLINK",
) {
  if (!n || !("SubLink" in n) || n.SubLink.subLinkType !== kind) return undefined;
  const stmt = n.SubLink.subselect;
  if (!stmt || !("SelectStmt" in stmt)) return undefined;
  const { fromClause, whereClause, ...rest } = stmt.SelectStmt;
  const target = singleTarget(rest);
  const item = fromClause?.[0];
  if (!target || !whereClause || fromClause?.length !== 1 || !item || !("RangeVar" in item))
    return undefined;
  const rel = item.RangeVar;
  const alias = rel.alias?.aliasname;
  if (
    !alias ||
    helper.names.includes(alias) ||
    rel.alias?.colnames ||
    rel.catalogname ||
    !rel.inh ||
    rel.schemaname !== table.schema ||
    rel.relname !== table.table
  )
    return undefined;
  return { alias, target, where: whereClause };
}

export function helperMembership(
  plan: HelperPlan,
  inner: Table,
  spec: NonNullable<Source["relationship"]>,
  via: Table | undefined,
  outerType: number,
  memberType: number,
  actor: boolean,
) {
  const positional = (v: SqlNode | undefined, number: number) =>
    !!v && "ParamRef" in v && v.ParamRef.number === number;
  const matchesLink = (v: SqlNode | undefined, h: Helper) => {
    if (!spec.via || !via) return false;
    const link = lookup(v, via, h, "EXPR_SUBLINK");
    return (
      !!link &&
      reference(link.target, link.alias, spec.via.key) &&
      equality(link.where, link.alias, spec.via.id, (v) => positional(v, 1))
    );
  };
  let linked = false;
  const count = actor ? 2 : 1;
  const signature = (h: Helper) =>
    h.arguments.length === count &&
    h.arguments[0] === (linked ? memberType : outerType) &&
    (!actor || h.arguments[1] === 2950);
  let current = plan;
  while ("FuncCall" in current.expr) {
    const wrapper = current.helper;
    const args = current.expr.FuncCall.args;
    const callee = current.calls.get(current.expr);
    if (
      (current.blocker && current.blocker !== "helper_cte") ||
      !callee ||
      !wrapper.stable ||
      wrapper.strict ||
      !signature(wrapper) ||
      args?.length !== count ||
      (actor && !positional(args[1], 2))
    )
      return false;
    if (parameter(args[0], wrapper) !== 0) {
      if (linked || !wrapper.fixed || !matchesLink(args[0], wrapper)) return false;
      linked = true;
    }
    current = callee;
  }
  const { helper, expr } = current;
  if (
    (current.blocker && current.blocker !== "helper_cte") ||
    !helper.fixed ||
    helper.strict ||
    !helper.stable ||
    !signature(helper)
  )
    return false;
  const row = helperRow(current);
  const from = row?.source.fromClause?.[0];
  const direct = lookup(expr, inner, helper, "EXISTS_SUBLINK");
  const members =
    row &&
    row.schema === inner.schema &&
    row.table === inner.table &&
    from &&
    "RangeVar" in from &&
    from.RangeVar.inh
      ? { alias: from.RangeVar.alias?.aliasname, where: row.source.whereClause }
      : direct;
  if (
    !members?.alias ||
    helper.names.includes(members.alias) ||
    !members.where ||
    !("BoolExpr" in members.where) ||
    members.where.BoolExpr.boolop !== "AND_EXPR"
  )
    return false;
  if (direct && (!("A_Const" in direct.target) || direct.target.A_Const.ival?.ival !== 1))
    return false;
  const { alias } = members;
  const terms = members.where.BoolExpr.args;
  const matchesKey = (v: SqlNode | undefined) =>
    spec.via && !linked ? matchesLink(v, helper) : positional(v, 1);
  const active = spec.active;
  return (
    !!terms &&
    terms.length >= 2 + Number(!!active) &&
    terms.some((n) => equality(n, alias, spec.key, matchesKey)) &&
    terms.some((n) =>
      equality(n, alias, spec.subject, (v) =>
        actor
          ? positional(v, 2)
          : !!v && "SQLValueFunction" in v && v.SQLValueFunction.op === "SVFOP_CURRENT_USER",
      ),
    ) &&
    (!active || terms.some((n) => reference(n, alias, active)))
  );
}

export function scalar(
  plan: HelperPlan,
  args: readonly (Predicate | undefined)[],
  columns: readonly (Column | undefined)[],
): Predicate | undefined {
  let work = 512;
  function apply(
    current: HelperPlan,
    values: readonly (Predicate | undefined)[],
    fields: readonly (Column | undefined)[],
  ): Predicate | undefined {
    const { helper: h, expr } = current;
    if (current.blocker || values.length !== h.arguments.length || --work < 0) return undefined;
    // A STRICT function suppresses execution on NULL, even if its expression would return true.
    if (h.strict && (values.length !== 1 || parameter(expr, h) !== 0)) return undefined;
    function lower(n: SqlNode | undefined, depth: number): Predicate | undefined {
      if (!n || depth > 32 || --work < 0) return undefined;
      const arg = parameter(n, h);
      if (arg >= 0) return h.arguments[arg] === 16 ? values[arg] : undefined;
      if ("FuncCall" in n) {
        const callee = current.calls.get(n);
        if (!callee || !h.stable) return undefined;
        const actual = n.FuncCall.args ?? [];
        const params = actual.map((a) => fields[parameter(a, h)]);
        const terms = actual.map((a) => lower(a, depth + 1));
        if (actual.some((_, i) => !params[i] && !terms[i])) return undefined;
        return apply(callee, terms, params);
      }
      if ("A_Const" in n) {
        if (n.A_Const.isnull) return constant(null);
        if (n.A_Const.boolval) return constant(n.A_Const.boolval.boolval === true);
      }
      if ("CaseExpr" in n) {
        const { arg, args, defresult } = n.CaseExpr;
        if (arg || !args?.length || args.length > 32) return undefined;
        let result = defresult ? lower(defresult, depth + 1) : constant(null);
        if (!result) return undefined;
        for (const arm of [...args].reverse()) {
          if (!("CaseWhen" in arm)) return undefined;
          const test = lower(arm.CaseWhen.expr, depth + 1);
          const yes = lower(arm.CaseWhen.result, depth + 1);
          if (!test || !yes) return undefined;
          result = { kind: "case", test, yes, no: result };
        }
        return result;
      }
      if ("CoalesceExpr" in n) {
        const terms = n.CoalesceExpr.args?.map((child) => lower(child, depth + 1));
        return terms?.length && terms.every((t) => t !== undefined)
          ? { kind: "coalesce", terms }
          : undefined;
      }
      if ("BoolExpr" in n) {
        const terms = n.BoolExpr.args?.map((child) => lower(child, depth + 1));
        if (!terms?.length || !terms.every((t) => t !== undefined)) return undefined;
        switch (n.BoolExpr.boolop) {
          case "NOT_EXPR":
            return terms.length === 1 && terms[0] ? negate(terms[0]) : undefined;
          case "AND_EXPR":
            return { kind: "and", terms };
          case "OR_EXPR":
            return { kind: "or", terms };
        }
      }
      if ("BooleanTest" in n || "NullTest" in n) {
        const arg = lower("BooleanTest" in n ? n.BooleanTest.arg : n.NullTest.arg, depth + 1);
        if (!arg) return undefined;
        const test = "BooleanTest" in n ? n.BooleanTest.booltesttype : n.NullTest.nulltesttype;
        switch (test) {
          case "IS_TRUE":
          case "IS_NOT_TRUE":
          case "IS_FALSE":
          case "IS_NOT_FALSE":
          case "IS_NULL":
          case "IS_NOT_NULL":
          case "IS_UNKNOWN":
          case "IS_NOT_UNKNOWN": {
            const p: Predicate = {
              kind: "is",
              arg,
              value: test.endsWith("TRUE") ? true : test.endsWith("FALSE") ? false : null,
            };
            return test.startsWith("IS_NOT_") ? negate(p) : p;
          }
        }
      }
      if ("A_Expr" in n && h.fixed && h.stable) {
        const { lexpr, rexpr, kind, name } = n.A_Expr;
        const op = name?.[0];
        if (kind !== "AEXPR_OP" || name?.length !== 1 || !op || !("String" in op)) return undefined;
        const i = parameter(lexpr, h);
        const column = fields[i];
        if (
          !column ||
          column.type !== 19 ||
          h.arguments[i] !== 19 ||
          !rexpr ||
          !("SQLValueFunction" in rexpr) ||
          rexpr.SQLValueFunction.op !== "SVFOP_CURRENT_USER"
        )
          return undefined;
        const match: Predicate = { kind: "role", column };
        return op.String.sval === "=" ? match : op.String.sval === "<>" ? negate(match) : undefined;
      }
      return undefined;
    }
    return lower(expr, 0);
  }
  const term = apply(plan, args, columns);
  if (!term) return undefined;
  // A chain of wrappers repeating an argument can expand exponentially.
  const stack = [term];
  let remaining = 512;
  while (stack.length) {
    const p = stack.pop();
    if (!p || --remaining < 0) return undefined;
    if (p.kind === "not" || p.kind === "is") stack.push(p.arg);
    if (p.kind === "case") stack.push(p.test, p.yes, p.no);
    if (p.kind === "and" || p.kind === "or" || p.kind === "coalesce") stack.push(...p.terms);
  }
  return term;
}
