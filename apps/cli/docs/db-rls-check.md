# Check direct table access (preview)

Run `supabase db rls check` against the local stack. The command reads Postgres catalogs in a read-only transaction. It never reads application rows or applies migrations. A direct `--remote=<postgres-url>` uses database roles by default. Keep connection strings out of logs. Use `--identity supabase` only when a trusted gateway binds the subject, anonymous requests have no subject, and the auth helper resolves through a trusted search path. The default local scope uses the configured API schemas and the `anon` and `authenticated` roles. The Postgres profile uses nonprivileged client roles and compares `name` columns with `current_user`. A shared role identifies the role, not the person.

```sh
supabase db rls check --table public.posts --role authenticated --operation select
supabase db rls check --intent supabase/rls-check.toml --output-format json
```

Without rules, the checker distinguishes missing privileges, policy closure, disabled or bypassed RLS, and whether admitted rows require a caller match. Confirm that the matching column is the right one. Use the JSON grant sources to find inherited privileges, and check `outside_rls` separately. Defaults affect future objects. Other routes are listed separately. A direct pass says nothing about access through those routes.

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

Policy analysis targets Postgres 17. The bounded evaluator checks all modeled combinations of up to nine inputs, including SQL NULL. Unrecognized expressions, functions, versions and over-budget checks remain unknown. A review is a prompt to inspect a setting or a possible row in the model. `--reproduce` illustrates eligible SELECT reviews with synthetic data in local Docker using a cached matching `postgres:17-alpine` image. It cannot confirm actual access.

For automation check `schema_version`, `scope`, `assumptions` and each expected key as well as `exit_code`. Exit 0 means the selected checks passed or an upper bound was satisfied by denial. Exit 1 signals review or violation, including unmet examples. Exit 2 signals incomplete coverage without a higher-priority finding. Exit 3 means invalid input or acquisition failure. A filter narrows the claim. Avoid treating dropped checks or newly missing privileges as fixes.
