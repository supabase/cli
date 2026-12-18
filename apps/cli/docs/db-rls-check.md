# Check direct table access (preview)

Run `supabase db rls check` against the local stack. The command reads Postgres catalogs in a read-only transaction. It never reads application rows or applies migrations. A direct `--remote=<postgres-url>` uses database roles by default. Keep connection strings out of logs. Use `--identity supabase` only when a trusted gateway binds the subject, anonymous requests have no subject, and the auth helper resolves through a trusted search path. The default local scope uses the configured API schemas and the `anon` and `authenticated` roles. The Postgres profile uses nonprivileged client roles and compares `name` columns with `current_user`. A shared role identifies the role, not the person.

```sh
supabase db rls check --table public.posts --role authenticated --operation select
supabase db rls check --intent supabase/rls-check.toml --output-format json
```

Without rules, the checker distinguishes missing privileges, policy closure, disabled or bypassed RLS, and whether admitted rows require a caller match. Confirm that the matching column is the right one. Use the JSON grant sources to find inherited privileges, and check `outside_rls` separately. Defaults affect future objects. Other routes are listed separately. A direct pass says nothing about access through those routes.

### How PostgreSQL chooses the effective policies

The CLI includes an in-memory PostgreSQL 17 engine. The default check needs no extra server, Docker image or network connection beyond the catalog connection. The optional `--reproduce` step still uses Docker.

The checker reads the expressions PostgreSQL has already bound to the source table. For each distinct combination of applicable policies, it creates an empty local table with a separate Boolean column for each `USING` and `WITH CHECK` expression. It asks PostgreSQL to rewrite a basic statement for each operation as a non-owner. The resulting column references identify the original predicates to check. For example, PostgreSQL decides whether an omitted `WITH CHECK` reuses a `USING` expression. The local engine receives generated SQL only. It never needs project rows, policy text or helper bodies.

These statements cover direct table operations. Use examples to describe extra reads from filters or `RETURNING`. The checker reuses the rewrite when two tables have the same policy commands, modes and clause presence. It handles up to 256 such combinations per run and 128 applicable policies per table and role. Beyond those limits, or if the engine cannot start or interpret a rewrite, the affected check returns `unknown` with `policy_rewrite_unavailable`. A missing grant can still establish denial.

### When the caller match goes through another relation

With the Supabase profile and no rule, `related_caller_bound` means every admitting path requires a caller match, and at least one path uses a related row. On that path the related row’s subject must match the request and its key must be linked to a column on the protected row. For example, a document’s project may identify a team, and the policy may require a row matching that team and the signed-in user. `caller_link` evidence identifies the relation, the subject and key columns, the originating document column, and whether an argument default or a lookup was involved.

This is a necessary condition. A view can compute its output columns, multiple projects can map to the same team, and a user may be able to change a mapping. Verify those sources and use an explicit `member_of` rule to require a particular relationship. A default caller match never satisfies an explicit rule by itself.

Postgres stores each default argument as a bound expression. For an omitted subject, the checker verifies the referenced function by its database identifier and checks its body. An explicitly supplied value takes precedence. The checker verifies the types of both equalities and rejects a named argument hidden by a relation column. The Supabase profile assumes that the request subject stays fixed and that built-in operators resolve through `pg_catalog` first. The checker follows a single read-only key projection even if a SQL function is marked volatile. It makes no assumption that two calls return the same value.

A stable SQL function can map the JWT subject to a numeric account ID. The checker verifies each possible result of a `CASE` separately. Every result must select a `bigint` key using a text or UUID equality to the gateway subject. An unqualified mapping table requires a unique catalog match. This assumes a trusted authentication search path with no temporary objects shadowing that table. Qualify the table in the function when possible. A different claim, ambiguous relation or branch returning an unrelated ID leaves the proof incomplete.

For a mixed `OR`, the checker verifies each alternative independently. For example, a direct author match or a team membership can both require the caller. The report marks the paths with `alternative`. An explicit `IS NULL` alternative on a nullable column can instead be sufficient on its own. The checker reports `nullable_alternative` for review only when that same condition is sufficient in every applicable phase and no restrictive condition can block it. This describes the policy expression. It cannot establish that a matching row exists or the statement will succeed.

### Owner-run membership checks

The default Supabase check can follow a `STABLE` SQL `SECURITY DEFINER` function whose sole statement requires a matching membership row. For example, a policy might call `is_member(team_id)` with this function body.

```sql
select exists (
  select 1 from public.memberships m
  where m.user_id = auth.uid() and m.team_id = $1
)
```

PostgreSQL runs the function as its owner. Inside the function, `current_user` identifies that owner. The request subject comes from the verified `auth.uid()` helper. A successful match requires both the subject and the supplied team key. The owner might see fewer rows, for example when the membership table forces RLS. The checker never infers that a row exists or that the owner can read it.

The checker follows a direct column argument or a key reached through a single correlated `EXISTS` lookup. The lookup must join the protected row to the same row that supplies the key. Check that the mapping is the one you intend. An aggregate such as `EXISTS (SELECT count(*) FROM ...)` can be true even when there are no matches, so it remains unknown.

The helper must read one ordinary table. An unqualified table requires `SET search_path = public`. The proof assumes a fixed subject, trusted identity resolution, `pg_catalog` first for built-in operators, `standard_conforming_strings = on` and no temporary objects shadowing the lookup. If every permissive alternative or a restrictive policy requires a subject, anonymous requests cannot match. These deductions apply to default checks without an explicit rule. Unsupported bodies and unverified alternatives can still produce `unknown`.

### Arrays returned by PL/pgSQL helpers

On PostgreSQL 17 the Supabase profile can follow a policy such as `team_id = ANY(public.visible_teams())`. No intent file is needed when every reachable return draws its elements from a caller-bound set. For example, a `STABLE SECURITY DEFINER` helper returning `text[]` with `SET search_path = public` could use this body.

```sql
DECLARE
  ids text[];
BEGIN
  SELECT array_agg(team::text) INTO ids
  FROM public.membership
  WHERE member = auth.uid()::text;
  RETURN ids;
END
```

The checker follows local assignments, `SELECT INTO`, `IF`, `ELSIF` and `ELSE`. It can track text and UUID keys converted to text, including intersections that filter the returned elements with `= ANY(ids)`. PostgreSQL parses the body. An embedded PostgreSQL instance checks types and operators on generated queries with the same supported types. The checker never runs the helper or reads application rows. An unverified return, dynamic SQL, an exception handler or a negated membership test can leave the result unknown.

Suppose the function also declares `alt text` and starts with this early return.

```sql
alt := public.optional_identity();
IF alt IS NOT NULL THEN
  RETURN ARRAY[alt];
END IF;
```

The checker cannot establish where that value comes from. **Leave this result unknown unless your deployment guarantees the function always returns SQL NULL for the role**, including inside owner-run functions. If that guarantee holds, record it in `supabase/rls-check.toml`.

```toml
[[identity]]
role = "authenticated"
function = "public.optional_identity()"
assume = "null"
```

Run `supabase db rls check --identity supabase` again. The report lists the assumption and the dependent evidence identifies the function in `identity_assumptions`. The contract leaves other roles unchanged. The checker verifies that the role exists and that the function is an unambiguous, no-argument SQL or PL/pgSQL function in `public` returning `text`. It cannot verify the deployment guarantee.

This reasoning establishes a necessary caller match for default checks. It does not establish that the caller can access a row, that the membership data is correct, or that an explicit rule or example holds. Identity contracts are unavailable with `--base`, `--snapshot` or the Postgres profile.

## Specify a maximum and a required workflow

By default the command looks for `supabase/rls-check.toml`. Use `--intent` to make a missing file an error. Each rule limits one operation. An optional column list limits grants. An example checks the privileges and policy conditions for one hypothetical statement on one candidate row. It does not execute SQL or promise that a write will commit.

```toml
[[rule]]
table = "public.posts"
role = "authenticated"
columns = ["title", "body"]
select = "author_id = auth.uid() OR published IS TRUE"

[[example]]
name = "Read my draft"
table = "public.posts"
role = "authenticated"
operation = "select"
columns = ["title"]
row = { author_id = "caller", published = false }
expect = "allow"

[[example]]
name = "Publish and return the title"
table = "public.posts"
role = "authenticated"
operation = "update"
columns = ["published"]
read = ["author_id"]
returning = ["title"]
row = { author_id = "caller", published = false }
set = { published = true }
expect = "allow"
```

Use `"caller"`, `"other"` or `"null"` for identity comparisons, and Boolean values or `"null"` for flags. Supply each policy input. Choose `expect = "deny"` for a negative example. A closed policy can satisfy a maximum and still fail an allow example.

| Operation | Inputs                                                        | Policy checks             |
| --------- | ------------------------------------------------------------- | ------------------------- |
| SELECT    | projected `columns` and `row`                                 | visible row               |
| INSERT    | written `columns` and proposed `row`                          | proposed row              |
| UPDATE    | written `columns`, original `row` and changed values in `set` | visible and proposed rows |
| DELETE    | original `row`                                                | visible row               |

List columns used by an UPDATE or DELETE filter in `read`. The model assumes the filter matches. Use `returning` for projected write results. Reading columns adds SELECT privileges and policies, including on proposed rows for INSERT and UPDATE. Complex write examples, including triggers, constraints, indexes and defaults, are conservatively unknown. Upsert, MERGE, row locks, partition routing and arbitrary SQL are outside the statement model.

## Interpret the result

Policy analysis targets Postgres 17. The bounded evaluator checks all modeled combinations of up to nine inputs, including SQL NULL. For a maximum-access check, a known condition can be enough to prove the limit. For example, `owner_role = current_user AND extra_check()` requires the caller match even when the checker cannot interpret `extra_check()`. The same check with `OR` stays unknown. The checker uses only necessary conditions for this proof, assuming the effective role and gateway identity stay fixed for the statement. It marks the proof with `necessary_conditions` in JSON. It never uses that approximation to assert that a row is admitted, evaluate a workflow example, construct a counterexample or compare snapshots. Unsupported versions, inconclusive conditions and over-budget checks remain unknown. A review is a prompt to inspect a setting or a possible row in the model. `--reproduce` illustrates eligible SELECT reviews with synthetic data in local Docker using a cached matching `postgres:17-alpine` image. It cannot confirm actual access.

For automation check `schema_version`, `scope`, `assumptions` and each expected key as well as `exit_code`. Exit 0 means the selected checks passed or an upper bound was satisfied by denial. Exit 1 signals review or violation, including unmet examples. Exit 2 signals incomplete coverage without a higher-priority finding. Exit 3 means invalid input or acquisition failure. A filter narrows the claim. Avoid treating dropped checks or newly missing privileges as fixes.

To prioritize unresolved checks, read `coverage.unknown_dependencies`. Each dependency category counts an operation once, even when both UPDATE phases reference it. Categories can overlap. `coverage.unknown_with_required_row` counts unresolved operations where at least one phase requires a row from a specific relation. These operations remain in `coverage.unknown`.

## Compare two independently prepared databases

```sh
supabase db rls check --snapshot /private/approved.json
# After preparing the candidate database in an isolated CI job
supabase db rls check --base /private/approved.json --output-format json
```

Use the same profile, Postgres version and filters. Supply a trusted local file. The command never checks out branches or executes migrations. A snapshot contains sensitive names, grant metadata, model truth tables, rules and synthetic example definitions. Store it privately outside the repository. Creation is exclusive, with mode 0600 on POSIX. A missing or unreadable baseline fails the run.

Read `changes` alongside the current results. Grant and row-filter comparisons report expansions, restrictions and changes in both directions. The row comparison uses the same modeled inputs across databases, independent of physical column numbers. UPDATE compares USING and WITH CHECK separately. These describe policy conditions, not changes in executable SQL. Review intent changes even when the new policy matches the new rule. `previous_check` evaluates the previous modeled limit when possible. Scope changes and removed entries require review. Incompatible or opaque gates cannot yield a clean comparison.

## Require organization membership

Declare the relationship independently of the policy. For this example the caller must have an active membership in the team identified by the paper.

```toml
[[relationship]]
name = "team"
table = "public.members"
key = "team_id"
subject = "user_id"
active = "active"

[[rule]]
table = "public.papers"
role = "authenticated"
select = "member_of(team_id, team)"
```

For a SQL helper that reads a CTE, a positive `EXISTS` can establish a necessary membership test even if other conditions further limit access. For example, the checker can follow the membership keys in this helper when the policy calls `public.team_member(team_id)` and the intent declares `member_of(team_id, team)`.

```sql
create function public.team_member(uuid) returns boolean
  language sql stable set search_path = pg_catalog as $$
  with permitted as (
    select m.team_id from public.members m
    where m.team_id = $1 and m.user_id = current_user and m.active
  )
  select exists (select 1 from permitted)
$$;
```

Without a relationship rule, `required_row` in the evidence means the indicated policy phase can succeed only if the named relation contributes a row. It does not say which row, whether the caller is a member, or whether the caller can change that relation. A permissive alternative without the same requirement prevents that conclusion unless a restrictive policy requires it. Aggregates such as `count(*)` can produce a row on empty input, so an `EXISTS` over an aggregate alone is insufficient.

For reports linked through a project, add `via = { table = "public.projects", id = "id", key = "org_id" }` to the relationship and use `select = "member_of(project_id, team)"` on the report table. Omit `active` only when membership requires no Boolean flag. Use `uuid`, `integer` or `bigint` keys. Both sides of each equality must have the same type. The subject is a UUID for the Supabase profile and a `name` for the Postgres profile.

The checker recognizes a correlated EXISTS with the declared equalities, an optional active flag and at most one intervening table. Write the intervening table first in an inner join. On PostgreSQL 17 with `--identity postgres`, the policy can also call a stable SQL or PL/pgSQL invoker helper with one key argument, `SET search_path = pg_catalog` and an expression such as `EXISTS (SELECT 1 FROM public.members m WHERE m.team_id = $1 AND m.user_id = current_user AND m.active)`. A declared `via` can replace `$1` with a lookup such as `(SELECT p.org_id FROM public.projects p WHERE p.id = $1)`. With `--identity supabase`, pass the caller as the second argument. For example, a policy on a table with a `bigint` team key can use this helper.

```sql
create function public.team_member(bigint, uuid) returns boolean
language sql stable set search_path = pg_catalog as $$
  select exists (
    select 1 from public.members m
    where m.team_id = $1 and m.user_id = $2 and m.active
  )
$$;

create policy team_read on public.papers for select to authenticated
  using (public.team_member(team_id, (select auth.uid())) and title is not null);
```

The checker verifies where the second argument comes from. Passing the paper’s author ID instead of the caller’s ID leaves the membership rule unverified. An additional `AND` filter can narrow access. With `OR`, every branch must require membership. Each permissive alternative must require the relationship unless a restrictive policy requires it for all alternatives. Unsupported joins and dependencies stay unknown. This is a necessary condition at query time. Check `relationship.dependencies` for write privileges separately. Membership changes, revocation timing, comparison of relational filters and a guarantee that every member can read are outside this proof.

## Include database routes

```sh
supabase db rls check --surface database --operation select --role authenticated
```

The default `direct` surface inventories other routes without requiring an answer for them. The `database` surface requires a result for each accessible view and callable routine in the selected schemas. A table filter still leaves those routes in scope. Include the source tables of views and functions in the selection.

A simple invoker view or a statically bound, zero-argument SQL function returning a projection can inherit a checked base SELECT limit. A Boolean column filter can narrow that projection. The checker records the role used for base privileges and policies. A different owner or definer role, an unselected source, an opaque routine, a materialized copy or an unsupported write path blocks a complete result. A policy helper defined in SQL as `RETURN flag` for one Boolean parameter is supported when the bound body simply returns that input. On PostgreSQL 17 the CLI also parses single-expression SQL bodies locally with PostgreSQL’s parser. It recognizes Boolean parameters, constants, `AND`, `OR`, `NOT`, truth and null tests, and `name` arguments compared to `current_user` with `SET search_path = pg_catalog`. Boolean expressions can use searched `CASE` and `COALESCE`. A NULL `WHEN` condition skips its branch. SQL functions can also pass values through up to eight nonrecursive `WITH` projections that each yield one row. Give every projected column a name and select only from the preceding projection. A filter, join, aggregate or set operation prevents this substitution. The same scalar rules apply to a PL/pgSQL block with one `RETURN` and no declarations or exception handlers. The checker reads eligible invoker functions from the catalog without calling them. Under `--identity supabase` it also recognizes a PL/pgSQL helper that stores the legacy subject setting or its JSON fallback in a text variable and returns it as a nullable UUID. This assumes trusted built-in resolution and consistent gateway-controlled subject settings. It checks the parsed expressions and the role’s privileges, regardless of the function name. Unsupported statements, ambiguous bindings and unavailable parser support leave the helper unresolved.

A policy can delegate to another SQL or PL/pgSQL helper. The checker follows schema-qualified calls with positional arguments and checks schema usage and function execution privileges for each role. For supported nested calls, it creates stand-in functions with the candidate signatures from the same catalog snapshot. PostgreSQL resolves the call, including an untyped `NULL` when possible. Distinct enum types keep separate identities without copying their labels. The checker then verifies the selected helper's body separately. For example, this wrapper preserves the caller check.

```sql
create function public.is_owner(who name) returns boolean
  language sql stable set search_path = pg_catalog
  as $$ select who = current_user $$;

create function public.can_read(who name, published boolean) returns boolean
  language sql stable
  as $$ select public.is_owner(who) and published $$;
```

A stable invoker wrapper may also pass a declared project lookup into a membership helper. A successful lookup of a function signature alone cannot establish what its body allows. Omitted defaults, unresolved overloads, unqualified routine names, cycles and unsupported bodies stay unknown. The checker follows at most eight call edges and considers up to 256 role-specific routine names and 256 overload candidates per run. It never uses a truncated set of candidates to choose an overload.

For a scalar lookup in an argument, the checker can fetch the projected column type from the catalog even if the table is outside the selected schemas. This does not add that table to the checks or read any rows. If analysis stops inside a resolved call, text output shows the chain. In JSON, the dependency evidence includes the root function in `name`, subsequent signatures in `via`, and the reason in `condition`. For example, `helper_cte` means a nested function uses a `WITH` query the checker cannot verify. SQL bodies are omitted.

`api_exposure` reports the local schema configuration when available. REST publication, GraphQL operations and gateway configuration remain unverified. A function's EXECUTE grant alone cannot establish that an HTTP endpoint exists.

## Preserve ownership across updates

```toml
[[rule]]
table = "public.posts"
role = "authenticated"
update = "author_id = auth.uid()"
immutable = ["author_id"]
```

Read `transitions` separately from the row ceiling. A direct update can preserve a column because the caller cannot assign it, or because both old and new row conditions force the same value. Two different owners can both differ from the caller. A rule requiring that difference alone cannot establish immutability. Triggers, generated columns and other unmodeled write effects prevent this proof. A review means reassignment has not been excluded.

To require that a reader hold no direct write grants on membership inputs, set `read_only = true` in the `[[relationship]]` block. This checks INSERT, UPDATE, DELETE and TRUNCATE privileges on both membership and intervening tables, including inherited and column grants. See `dependency_limits`. A violation identifies a grant, even if a policy blocks the write. This covers the selected effective role and direct table operations only. Indirect writes, other roles, stale tokens and transactions spanning a revocation require separate checks.

## Pin a baseline to a local commit

With the approved checkout and a matching database already prepared, run `supabase db rls check --snapshot @HEAD`. From the candidate checkout in the same repository, run `supabase db rls check --base main --output-format json`. Git resolves the local ref to a commit. For a ref containing slashes use `--base @origin/main`. Resolution does not fetch, switch branches or run migrations.

Each commit has a single exclusive snapshot under `supabase/rls-check` inside the Git common directory. A missing snapshot, mismatched commit or missing Git executable fails the comparison. CI using independent clones can provide a trusted `--base /private/approved.json` instead. The operator is responsible for matching the database to the checkout. The stored commit identifies the checkout and does not attest to database provenance.

Use a separate rule for each operation. SELECT and DELETE check the existing row against `USING`. INSERT checks the proposed row against `WITH CHECK`. For an applicable `FOR ALL` policy that omits `WITH CHECK`, Postgres reuses its `USING` expression.

```toml
[[rule]]
table = "public.papers"
role = "authenticated"
insert = "member_of(team_id, team)"

[[rule]]
table = "public.papers"
role = "authenticated"
delete = "member_of(team_id, team)"
```

UPDATE checks both the old and proposed rows, including the fallback to `USING` when `WITH CHECK` is absent. A person who belongs to two teams can meet both conditions while moving a paper. Combine the two requirements when the team must stay fixed.

```toml
[[rule]]
table = "public.papers"
role = "authenticated"
update = "member_of(team_id, team)"
immutable = ["team_id"]
```

When membership is the only restriction on the team key, the checker requests review. Grant UPDATE only on editable columns to establish immutability for simple direct updates. A membership proof refers to the statement's visible database snapshot. It cannot promise that a transaction already in progress sees a concurrent revocation.
