import { Effect, Predicate } from "effect";
import pg from "pg";
import { expect } from "vitest";

// These inputs and labels are independent of the CLI policy decoder and evaluator.
type Operation = "select" | "insert" | "update" | "delete";
type Owner = "alice" | "bob" | null;
type Observation = "one" | "filtered" | "42501";
type Verdict = readonly [string, string];

interface Options {
  privilege?: string | null;
  grantee?: string;
  role?: "alice" | "auditor";
  enabled?: boolean;
  force?: boolean;
  owned?: boolean;
  published?: boolean | null;
  transfer?: boolean;
  projectNotes?: boolean;
}

const bound = ["pass", "caller_bound"] as const;
const open = ["review", "unbound_access"] as const;
const closed = ["denied", "policy_closed"] as const;
const missing = ["denied", "no_grant"] as const;
const bypass = ["review", "rls_bypassed"] as const;
const opaque = ["unknown", "unsupported_expression"] as const;
const mine = "using (owner_role = current_user)";
const any = "using (true)";
const checked = "for insert with check (owner_role = current_user)";

function example(
  table: string,
  operation: Operation,
  policies: string[],
  owner: Owner,
  observation: Observation,
  verdict: Verdict,
  options: Options = {},
) {
  const role = options.role ?? "alice";
  const values = `(${owner === null ? "null" : `'${owner}'`}, ${options.published === undefined ? false : options.published}, 'before', 'private')`;
  const setup = [
    `create table ${table} (owner_role name, published boolean, body text, notes text)`,
    operation === "insert" ? "" : `insert into ${table} values ${values}`,
    options.enabled === false ? "" : `alter table ${table} enable row level security`,
    options.force ? `alter table ${table} force row level security` : "",
    options.owned ? `alter table ${table} owner to alice` : "",
    options.privilege === null
      ? ""
      : `grant ${options.privilege ?? operation} on ${table} to ${options.grantee ?? role}`,
    ...policies.map((p, i) => `create policy rule_${i} on ${table} ${p}`),
  ]
    .filter(Boolean)
    .join(";\n");
  const requests = {
    select: `select ${options.projectNotes ? "notes" : "body"} from ${table}`,
    insert: `insert into ${table} values ${values}`,
    update: `update ${table} set body='after'${options.transfer ? ", owner_role='bob'" : ""}`,
    delete: `delete from ${table}`,
  };
  return {
    table,
    role,
    operation,
    owner,
    setup,
    request: requests[operation],
    observation,
    verdict,
    options,
  };
}

const examples = [
  example("visible_self", "select", [mine], "alice", "one", bound),
  example("hidden_peer", "select", [mine], "bob", "filtered", bound),
  example("null_identity", "select", [mine], null, "filtered", bound),
  example("reverse_operand", "select", ["using(current_user=owner_role)"], "alice", "one", bound),
  example(
    "negated_inequality",
    "select",
    ["using(not (owner_role<>current_user))"],
    "bob",
    "filtered",
    bound,
  ),
  example("permissive_union", "select", [mine, any], "bob", "one", open),
  example(
    "restrictive_intersection",
    "select",
    [any, `as restrictive ${mine}`],
    "bob",
    "filtered",
    bound,
  ),
  example("restrictive_only", "select", [`as restrictive ${mine}`], "alice", "filtered", closed),
  example("empty_policy_set", "select", [], "alice", "filtered", closed),
  example("select_omitted", "select", ["for select"], "alice", "filtered", closed),
  example("all_omitted", "select", ["for all"], "alice", "filtered", closed),
  example("wrong_command", "select", [`for delete ${mine}`], "alice", "filtered", closed),
  example("wrong_role", "select", ["to outsiders using(true)"], "alice", "filtered", closed),
  example("null_condition", "select", ["using(null::boolean)"], "alice", "filtered", closed),
  example("nullable_negation", "select", ["using(not published)"], "bob", "filtered", open, {
    published: null,
  }),
  example("null_is_not_true", "select", ["using(published is not true)"], "bob", "one", open, {
    published: null,
  }),
  example("null_owner_is_public", "select", ["using(owner_role is null)"], null, "one", open),
  example(
    "both_required",
    "select",
    ["using(owner_role=current_user and published is true)"],
    "alice",
    "one",
    bound,
    { published: true },
  ),
  example("rls_off", "select", [mine], "bob", "one", ["review", "rls_disabled"], {
    enabled: false,
  }),
  example("table_owner", "select", [], "alice", "one", bypass, { owned: true }),
  example("forced_owner", "select", [], "alice", "filtered", closed, { owned: true, force: true }),
  example("forced_bypass", "select", [], "alice", "one", bypass, { role: "auditor", force: true }),
  example(
    "inherited_grant_and_policy",
    "select",
    ["to readers using(owner_role=current_user)"],
    "alice",
    "one",
    bound,
    { privilege: "select(body)", grantee: "readers" },
  ),
  example("unavailable_membership", "select", [any], "alice", "42501", missing, {
    grantee: "outsiders",
  }),
  example("public_grant", "select", [mine], "alice", "one", bound, {
    privilege: "select(body)",
    grantee: "public",
  }),
  example("ungranted_projection", "select", [mine], "alice", "42501", bound, {
    privilege: "select(body)",
    projectNotes: true,
  }),
  example("boolean_passthrough", "select", ["using(visibility(published))"], "bob", "one", open, {
    published: true,
  }),
  example("helper_own", "select", ["using(owns(owner_role))"], "alice", "one", bound),
  example("helper_peer", "select", ["using(owns(owner_role))"], "bob", "filtered", bound),
  example("helper_null", "select", ["using(owns(owner_role))"], null, "filtered", bound),
  example(
    "helper_check",
    "insert",
    ["for insert with check(accepted(owner_role=current_user,published))"],
    "bob",
    "42501",
    bound,
    { published: null },
  ),
  example(
    "helper_null_allowed",
    "insert",
    ["for insert with check(accepted(owner_role=current_user,published))"],
    "alice",
    "one",
    bound,
    { published: null },
  ),
  example("helper_denied", "select", ["using(disabled(published))"], "alice", "filtered", closed),
  example("strict_helper", "select", ["using(null_flag(published))"], "alice", "filtered", opaque, {
    published: null,
  }),
  example("volatile_helper", "select", ["using(variable(published))"], "alice", "one", opaque, {
    published: true,
  }),
  example("definer_helper", "select", ["using(privileged(published))"], "alice", "one", opaque, {
    published: true,
  }),
  example("multi_statement", "select", ["using(several(published))"], "bob", "one", opaque),
  example(
    "helper_has_where",
    "select",
    ["using(with_filter(published))"],
    "alice",
    "filtered",
    opaque,
    { published: true },
  ),
  example(
    "guarded_function",
    "select",
    ["using(owner_role=current_user and with_filter(published))"],
    "bob",
    "filtered",
    bound,
  ),
  example(
    "guarded_case",
    "select",
    ["using(case when owner_role=current_user then with_filter(published) else false end)"],
    "bob",
    "filtered",
    bound,
  ),
  example(
    "opaque_restrictive",
    "select",
    [mine, "as restrictive using(variable(published))"],
    "alice",
    "one",
    bound,
    { published: true },
  ),
  example(
    "opaque_permissive",
    "select",
    [mine, "using(variable(published))"],
    "bob",
    "one",
    opaque,
    { published: true },
  ),
  example(
    "unknown_negation",
    "select",
    ["using(not (owner_role=current_user and variable(published)))"],
    "bob",
    "one",
    opaque,
  ),
  example(
    "opaque_disjunction",
    "select",
    ["using(owner_role=current_user or variable(published))"],
    "bob",
    "one",
    opaque,
    { published: true },
  ),
  example(
    "opaque_false",
    "select",
    ["using(false and variable(published))"],
    "bob",
    "filtered",
    closed,
  ),
  example(
    "opaque_write",
    "insert",
    ["for insert with check(owner_role=current_user and variable(published))"],
    "bob",
    "42501",
    bound,
    { published: true },
  ),
  example("cached_caller", "select", ["using(cached_owner(owner_role))"], "alice", "one", opaque),
  example(
    "case_direct",
    "select",
    ["using(case when published then false else coalesce(owner_role=current_user,false) end)"],
    "alice",
    "one",
    bound,
    { published: null },
  ),
  example(
    "case_direct_peer",
    "select",
    ["using(case when published then true else owner_role=current_user end)"],
    "bob",
    "one",
    open,
    { published: true },
  ),
  example("case_false", "select", ["using(coalesce(published,true))"], "bob", "filtered", open, {
    published: false,
  }),
  example("cte_own", "select", ["using(cte_gate(owner_role, published))"], "alice", "one", bound, {
    published: true,
  }),
  example(
    "cte_peer",
    "select",
    ["using(cte_gate(owner_role, published))"],
    "bob",
    "filtered",
    bound,
    { published: true },
  ),
  example(
    "cte_null",
    "select",
    ["using(cte_gate(owner_role, published))"],
    null,
    "filtered",
    bound,
    { published: true },
  ),
  example(
    "cte_insert_denied",
    "insert",
    ["for insert with check(cte_gate(owner_role, published))"],
    "bob",
    "42501",
    bound,
    { published: true },
  ),
  example(
    "case_own",
    "select",
    ["using(case_gate(owner_role, published))"],
    "alice",
    "one",
    bound,
    { published: true },
  ),
  example(
    "case_peer",
    "select",
    ["using(case_gate(owner_role, published))"],
    "bob",
    "filtered",
    bound,
    { published: true },
  ),
  example(
    "case_null",
    "select",
    ["using(case_gate(owner_role, published))"],
    null,
    "filtered",
    bound,
    { published: true },
  ),
  example(
    "case_no_else",
    "select",
    ["using(case_nullable(published))"],
    "alice",
    "filtered",
    open,
    { published: null },
  ),
  example(
    "case_nested",
    "select",
    ["using(case_nested_gate(owner_role, published))"],
    "alice",
    "one",
    bound,
    { published: true },
  ),
  example("cte_multirow", "select", ["using(cte_multi(published))"], "alice", "one", opaque, {
    published: true,
  }),
  example(
    "cte_filtered",
    "select",
    ["using(cte_filtered(published))"],
    "alice",
    "filtered",
    opaque,
    { published: true },
  ),
  example("pl_owner", "select", ["using(pl_owns(owner_role))"], "alice", "one", bound),
  example("pl_peer", "select", ["using(pl_owns(owner_role))"], "bob", "filtered", bound),
  example("pl_null", "select", ["using(pl_flag(published))"], null, "one", open, {
    published: null,
  }),
  example(
    "nested_chain_own",
    "select",
    ["using(nested_gate(owner_role, published))"],
    "alice",
    "one",
    bound,
    { published: true },
  ),
  example(
    "nested_chain_peer",
    "select",
    ["using(nested_gate(owner_role, published))"],
    "bob",
    "filtered",
    bound,
    { published: true },
  ),
  example(
    "nested_chain_null",
    "select",
    ["using(nested_gate(owner_role, published))"],
    null,
    "filtered",
    bound,
    { published: true },
  ),
  example(
    "nested_chain_not",
    "select",
    ["using(not (nested_gate(owner_role, published)))"],
    "bob",
    "one",
    open,
    { published: true },
  ),
  example(
    "nested_chain_insert",
    "insert",
    ["for insert with check(nested_gate(owner_role, published))"],
    "alice",
    "one",
    bound,
    { published: true },
  ),
  example(
    "nested_chain_literal_true",
    "select",
    ["using(nested_literal(true))"],
    "bob",
    "one",
    open,
  ),
  example(
    "nested_chain_literal_false",
    "select",
    ["using(nested_literal(false))"],
    "alice",
    "filtered",
    closed,
  ),
  example(
    "nested_unqualified",
    "select",
    ["using(nested_unqualified(owner_role))"],
    "alice",
    "one",
    opaque,
  ),
  example(
    "nested_definer",
    "select",
    ["using(nested_definer(owner_role))"],
    "alice",
    "filtered",
    opaque,
  ),
  example(
    "nested_volatile",
    "select",
    ["using(nested_volatile(owner_role))"],
    "alice",
    "one",
    opaque,
  ),
  example(
    "nested_default",
    "select",
    ["using(nested_default(owner_role))"],
    "alice",
    "one",
    opaque,
  ),
  example(
    "nested_null_prefers_text",
    "select",
    ["using(nested_null_prefers_text(owner_role))"],
    "alice",
    "filtered",
    closed,
  ),
  example("pl_multi", "select", ["using(pl_multi_step(published))"], "bob", "one", opaque),
  example("pl_exception", "select", ["using(pl_catch(published))"], "alice", "filtered", opaque),
  example("helper_no_path", "select", ["using(dynamic_path(owner_role))"], "alice", "one", opaque),
  example(
    "opaque_query",
    "select",
    ["using(exists(select 1 where false))"],
    "alice",
    "filtered",
    opaque,
  ),
  example("insert_own", "insert", [checked], "alice", "one", bound),
  example("insert_peer", "insert", [checked], "bob", "42501", bound),
  example("insert_null", "insert", [checked], null, "42501", bound),
  example("insert_fallback", "insert", [mine], "alice", "one", bound),
  example("insert_fallback_peer", "insert", [mine], "bob", "42501", bound),
  example("insert_open", "insert", ["for insert with check(true)"], "bob", "one", open),
  example("insert_omitted", "insert", ["for insert"], "alice", "42501", closed),
  example("insert_no_grant", "insert", [checked], "alice", "42501", missing, { privilege: null }),
  example("update_own", "update", [mine], "alice", "one", bound),
  example("update_peer", "update", [mine], "bob", "filtered", bound),
  example("update_transfer", "update", [mine], "alice", "42501", bound, { transfer: true }),
  example("update_explicit_check", "update", [`${mine} with check(true)`], "alice", "one", open, {
    transfer: true,
  }),
  example(
    "update_blocked_old",
    "update",
    ["for update using(false) with check(true)"],
    "alice",
    "filtered",
    closed,
  ),
  example(
    "update_blocked_new",
    "update",
    ["for update using(true) with check(false)"],
    "alice",
    "42501",
    closed,
  ),
  example("update_no_grant", "update", [mine], "alice", "42501", missing, { privilege: null }),
  example("delete_own", "delete", [mine], "alice", "one", bound),
  example("delete_peer", "delete", [mine], "bob", "filtered", bound),
  example("delete_no_grant", "delete", [mine], "alice", "42501", missing, { privilege: null }),
  example("delete_open", "delete", ["for delete using(true)"], "bob", "one", open),
  example("delete_closed", "delete", [], "alice", "filtered", closed),
];

export const connectReference = Effect.fn("Test.connectReference")(function* (port: number) {
  const client = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new pg.Client({
          host: "127.0.0.1",
          port,
          database: "postgres",
          user: "postgres",
          password: "postgres",
          ssl: false,
          connectionTimeoutMillis: 5000,
        }),
    ),
    (db) => Effect.promise(() => db.end()),
  );
  yield* Effect.tryPromise(() => client.connect());
  return (sql: string) => Effect.tryPromise(() => client.query(sql));
});

export const observeReference = Effect.fn("Test.observeRlsReference")(function* (port: number) {
  const query = yield* connectReference(port);
  yield* query(`create role catalog_reader login password 'fixture';
    alter role catalog_reader set default_transaction_read_only=on;
    create role alice;
    create role auditor bypassrls;
    create role readers;
    create role outsiders;
    grant readers to alice;
    create function owns(who name) returns boolean language sql stable set search_path=pg_catalog as $$ select who=current_user $$;
    create function accepted(ok boolean,locked boolean) returns boolean language sql stable as $$ select ok and locked is not true $$;
    create function disabled(boolean) returns boolean language sql stable as $$ select $1 and not $1 $$;
    create function null_flag(boolean) returns boolean language sql immutable strict as $$ select $1 is null $$;
    create function variable(boolean) returns boolean language sql volatile as $$ select $1 $$;
    create function privileged(boolean) returns boolean language sql stable security definer as $$ select $1 $$;
    create function several(boolean) returns boolean language sql stable as $$ select $1; select true $$;
    create function with_filter(boolean) returns boolean language sql stable as $$ select $1 where false $$;
    create function cached_owner(name) returns boolean language sql immutable set search_path=pg_catalog as $$ select $1=current_user $$;
    create function cte_gate(name, boolean) returns boolean language sql stable set search_path=pg_catalog as $$ with a as materialized (select $1 = current_user as mine, $2 as enabled), b as (select a.mine and a.enabled as allowed from a) select allowed from b $$;
    create function case_gate(name, boolean) returns boolean language sql stable set search_path=pg_catalog as $$ select case when $1 = current_user then coalesce($2, false) else false end $$;
    create function case_nullable(boolean) returns boolean language sql stable set search_path=pg_catalog as $$ select case when $1 is true then true end $$;
    create function case_leaf(boolean) returns boolean language sql stable set search_path=pg_catalog as $$ select coalesce($1, false) $$;
    create function case_nested_gate(name, boolean) returns boolean language sql stable set search_path=pg_catalog as $$ select case when $1 = current_user then public.case_leaf($2) else false end $$;
    create function cte_multi(boolean) returns boolean language sql stable set search_path=pg_catalog as $$ with a as (select $1 as allowed union all select true) select allowed from a $$;
    create function cte_filtered(boolean) returns boolean language sql stable set search_path=pg_catalog as $$ with a as (select $1 as allowed where false) select allowed from a $$;
    create function pl_owns(who name) returns boolean language plpgsql stable set search_path=pg_catalog as $$ begin return who=current_user; end; $$;
    create function pl_flag(boolean) returns boolean language plpgsql stable as $$ begin return $1 is not false; end; $$;
    create function pl_multi_step(boolean) returns boolean language plpgsql stable as $$ begin perform 1; return not $1; end; $$;
    create function pl_catch(boolean) returns boolean language plpgsql stable as $$ begin return $1; exception when others then return true; end; $$;
    create function dynamic_path(name) returns boolean language sql stable as $$ select $1=current_user $$;
    create function visibility(boolean) returns boolean language sql stable as $$ select $1 $$;
    create schema nested;
    grant usage on schema nested to alice;
    create function nested.leaf(flag boolean, who name) returns boolean language sql stable set search_path=pg_catalog as $$ select flag and who=current_user $$;
    create function nested.middle(flag boolean, who name) returns boolean language plpgsql stable set search_path=pg_catalog as $$ begin return nested.leaf(flag, who); end; $$;
    create function nested.literal(flag boolean) returns boolean language sql stable as $$ select flag $$;
    create function nested_literal(flag boolean) returns boolean language sql stable as $$ select nested.literal(flag) $$;
    create function nested_gate(who name, flag boolean) returns boolean language sql stable as $$ select nested.middle(flag, who) and nested.literal(true) $$;
    create function nested.leaf(flag boolean, who text) returns boolean language sql stable as $$ select true $$;
    create function nested.unqualified(who name) returns boolean language sql stable as $$ select owns(who) $$;
    create function nested_unqualified(who name) returns boolean language sql stable as $$ select nested.unqualified(who) $$;
    create function nested.definer(who name) returns boolean language sql stable security definer as $$ select nested.leaf(true, who) $$;
    create function nested_definer(who name) returns boolean language sql stable as $$ select nested.definer(who) $$;
    create function nested.volatile(who name) returns boolean language sql volatile as $$ select nested.leaf(true, who) $$;
    create function nested_volatile(who name) returns boolean language sql stable as $$ select nested.volatile(who) $$;
    create function nested.defaulted(who name, flag boolean default true) returns boolean language sql stable as $$ select nested.leaf(flag, who) $$;
    create function nested_default(who name) returns boolean language sql stable as $$ select nested.defaulted(who) $$;
    create function nested.preferred_text(who name, flag text) returns boolean language sql stable as $$ select false $$;
    create function nested.preferred_text(who name, flag boolean) returns boolean language sql stable as $$ select true $$;
    create function nested_null_prefers_text(who name) returns boolean language sql stable as $$ select nested.preferred_text(who, null) $$;
    ${examples.map((e) => e.setup).join(";\n")}`);
  for (const test of examples) {
    const { role, table, operation, request, observation, owner, options } = test;
    yield* query(`set role ${role}`);
    const actual = yield* query(request).pipe(
      Effect.catchIf(
        (error) => Predicate.hasProperty(error.cause, "code") && error.cause.code === "42501",
        () => Effect.succeed("42501" as const),
      ),
    );
    yield* query("reset role");
    if (observation === "42501") expect(actual, table).toBe("42501");
    else {
      expect(actual, table).toMatchObject({
        rowCount: observation === "one" ? 1 : 0,
        rows: operation === "select" && observation === "one" ? [{ body: "before" }] : [],
      });
    }
    const empty =
      operation === "delete"
        ? observation === "one"
        : operation === "insert" && observation !== "one";
    const updated = operation === "update" && observation === "one";
    const stored = yield* query(`select owner_role,body from ${table}`);
    expect(stored.rows, table).toEqual(
      empty
        ? []
        : [
            {
              owner_role: updated && options.transfer ? "bob" : owner,
              body: updated ? "after" : "before",
            },
          ],
    );
  }
  return examples.map(({ table, role, operation, verdict: [status, code] }) => ({
    key: { schema: "public", table, role, operation },
    status,
    code,
  }));
});
