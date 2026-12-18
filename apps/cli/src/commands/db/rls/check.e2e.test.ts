import { BunServices } from "@effect/platform-bun";
import { beforeAll, describe, expect, it } from "@effect/vitest";
import { Effect, FileSystem, Path, Schema } from "effect";
import { runDockerEffect, runSupabaseEffect } from "../../../../tests/helpers/cli.ts";
import { connectReference, observeReference } from "../../../../tests/helpers/rls-reference.ts";

const postgresHost = Effect.fn("Test.rlsHost")(function* () {
  const db = yield* Effect.acquireRelease(
    runDockerEffect([
      "create",
      "--rm",
      "--read-only",
      "--tmpfs",
      "/tmp:mode=1777",
      "--tmpfs",
      "/var/lib/postgresql/data:mode=1777",
      "-p",
      "127.0.0.1::5432",
      "--user",
      "postgres",
      "--entrypoint",
      "sleep",
      "postgres:17-alpine",
      "1200",
    ]).pipe(Effect.map((r) => r.stdout.trim())),
    (id) => runDockerEffect(["rm", "-f", id]).pipe(Effect.orDie),
  );
  yield* runDockerEffect(["start", db]);
  return db;
});

const project = Effect.fn("Test.rlsProject")(function* (db: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const cwd = yield* fs.makeTempDirectoryScoped({ prefix: "supabase-check-" });
  const exec = (...args: string[]) => runDockerEffect(["exec", db, ...args]);
  const sql = (statement: string) =>
    exec("psql", "-XAt", "-v", "ON_ERROR_STOP=1", "-h", "/tmp", "-d", "postgres", "-c", statement);
  // The host keeps its assigned port. Each case owns a fresh cluster, including its roles.
  yield* Effect.acquireRelease(
    exec(
      "sh",
      "-ec",
      `echo postgres > /tmp/pass
initdb -D /var/lib/postgresql/data/test --auth-host=scram-sha-256 --auth-local=trust --pwfile=/tmp/pass
echo "host postgres postgres,catalog_reader 0.0.0.0/0 scram-sha-256" >> /var/lib/postgresql/data/test/pg_hba.conf
pg_ctl -D /var/lib/postgresql/data/test -l /tmp/log -o "-k /tmp -h 0.0.0.0" -w start || { cat /tmp/log >&2; exit 1; }`,
    ),
    () =>
      exec(
        "sh",
        "-ec",
        "pg_ctl -D /var/lib/postgresql/data/test -m fast -w stop && rm -rf /var/lib/postgresql/data/test",
      ).pipe(Effect.orDie),
  );
  const addr = (yield* runDockerEffect(["port", db, "5432/tcp"])).stdout.trim();
  expect(addr).toMatch(/^127\.0\.0\.1:\d+$/);
  yield* fs.makeDirectory(path.join(cwd, "supabase"));
  yield* fs.writeFileString(
    path.join(cwd, "supabase", "config.toml"),
    `project_id = "checks"
[db]
port = ${addr.split(":")[1]}
major_version = 17
[api]
schemas = ["public"]
`,
  );

  return { fs, path, cwd, addr, sql };
});
const decode = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown));

describe("supabase db rls check", () => {
  let host: string;
  beforeAll(
    () =>
      postgresHost().pipe(
        Effect.tap((id) =>
          Effect.sync(() => {
            host = id;
          }),
        ),
        Effect.asVoid,
        Effect.provide(BunServices.layer),
      ),
    120_000,
  );
  it.live(
    "keeps model examples at review and verifies a migration with no user rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, cwd, addr, sql } = yield* project(host);
          yield* sql(`create role anon;
create role authenticated;
create schema auth;
grant usage on schema auth to authenticated;
create function auth.uid() returns uuid language sql stable as $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
create table posts(author_id uuid not null, published boolean not null, title text, body text, notes text);
grant select(title,body) on posts to authenticated;
alter table posts enable row level security;
create policy mine on posts for select to authenticated using(author_id=(select auth.uid()));
create policy feed on posts for select to authenticated using(true);`);
          const check = Effect.fnUntraced(function* (code: number, ...args: string[]) {
            const run = yield* runSupabaseEffect(
              ["db", "rls", "check", "--output-format", "json", ...args],
              { cwd },
            );
            expect(run.exitCode, run.stderr + run.stdout).toBe(code);
            const report = yield* decode(run.stdout);
            expect(report).toMatchObject({ schema_version: 1, exit_code: code });
            return report;
          });
          expect(yield* check(1)).toMatchObject({
            intent_file: null,
            scope: { route: "direct_table", statement_shape: "operation_only" },
            coverage: {
              selected: 8,
              missing_privilege: 7,
              policy_closed: 0,
              passed: 0,
              reviews: 1,
              violations: 0,
              unknown: 0,
              unknown_reasons: {},
            },
            results: expect.arrayContaining([
              expect.objectContaining({
                status: "review",
                code: "unbound_access",
                property: "caller_match",
                basis: "policy_model",
              }),
              expect.objectContaining({
                status: "denied",
                code: "no_grant",
                property: "direct_privilege",
                basis: "catalog",
              }),
            ]),
          });
          yield* sql(`create role customer;
create role readers;
grant readers to customer;
create table docs(owner_role name, title text);
grant select(title), insert, update, delete, truncate on docs to readers;
alter default privileges in schema public grant select on tables to readers;
alter table docs enable row level security;
create policy owned on docs for all to readers using(owner_role=current_user);`);
          expect(
            yield* check(
              0,
              `--remote=postgresql://postgres:postgres@${addr}/postgres?sslmode=disable`,
              "--table",
              "public.docs",
              "--role",
              "customer",
            ),
          ).toMatchObject({
            target: { profile: "postgres" },
            memberships: [
              { role: "customer", member_of: "readers", inherited: true, can_set: true },
            ],
            outside_rls: [{ table: "docs", role: "customer", privileges: ["TRUNCATE"] }],
            default_acl_entries: expect.arrayContaining([
              expect.objectContaining({ role: "readers", operation: "SELECT" }),
            ]),
            results: ["select", "insert", "update", "delete"].map((operation) => ({
              key: { operation },
              grant_sources: [{ source: "inherited", grantee: "readers", operation }],
              status: "pass",
              code: "caller_bound",
            })),
          });
          expect(
            yield* check(
              1,
              "--identity",
              "supabase",
              `--remote=postgresql://postgres:postgres@${addr}/postgres?sslmode=disable`,
              "--table",
              "public.docs",
              "--role",
              "customer",
              "--operation",
              "select",
            ),
          ).toMatchObject({
            identity_source: "explicit",
            target: { profile: "supabase" },
            results: [{ code: "unbound_access" }],
          });
          const file = path.join(cwd, "supabase", "rls-check.toml");
          yield* fs.writeFileString(
            file,
            `[[rule]]
table="public.docs"
role="customer"
update="TRUE"
immutable=["owner_role"]

[[example]]
name="Transfer ownership"
table="public.docs"
role="customer"
operation="update"
columns=["owner_role"]
row={owner_role="caller"}
set={owner_role="other"}
expect="deny"`,
          );
          const update = [
            "--table",
            "public.docs",
            "--role",
            "customer",
            "--operation",
            "update",
            "--identity",
            "postgres",
          ];
          expect(yield* check(0, ...update)).toMatchObject({
            transitions: [{ status: "pass", code: "same_value_required" }],
            examples: [{ status: "pass", code: "with_check_rejected" }],
          });
          yield* sql("alter policy owned on docs with check(true)");
          expect(yield* check(1, ...update)).toMatchObject({
            results: [{ status: "pass" }],
            transitions: [{ status: "review", code: "reassignment_not_excluded" }],
            examples: [{ status: "review", observed: "allow" }],
          });
          yield* fs.writeFileString(
            file,
            `[[rule]]
table="public.posts"
role="authenticated"
columns=["title","body"]
select="author_id = auth.uid() OR published IS TRUE"`,
          );
          const focus = [
            "--role",
            "authenticated",
            "--operation",
            "select",
            "--table",
            "public.posts",
          ];
          expect(yield* check(1, ...focus, "--reproduce")).toMatchObject({
            scope: { filtered: true },
            results: [
              {
                status: "review",
                code: "policy_outside_intent",
                property: "row_limit",
                basis: "policy_model",
                evidence: expect.arrayContaining([
                  { kind: "model_example", condition: "synthetic_read" },
                ]),
              },
            ],
          });
          const unavailable = yield* runSupabaseEffect(
            ["db", "rls", "check", ...focus, "--reproduce", "--output-format", "text"],
            { cwd, env: { DOCKER_CONTEXT: "missing-rls-fixture-context", DOCKER_HOST: undefined } },
          );
          expect(unavailable.exitCode, unavailable.stderr).toBe(1);
          expect(unavailable.stdout).toContain("REVIEW  public.posts");
          expect(unavailable.stdout).toContain("Confirmation unknown");
          yield* sql("alter policy feed on posts using(published is true)");
          const baseline = path.join(cwd, "approved.json");
          expect(yield* check(0, ...focus, "--snapshot", baseline)).toMatchObject({
            results: [{ status: "pass", code: "intent_proved" }],
          });
          yield* sql("grant select(notes) on posts to public");
          expect(yield* check(1, ...focus, "--base", baseline)).toMatchObject({
            changes: expect.arrayContaining([
              expect.objectContaining({ kind: "grants", direction: "expanded", added: ["notes"] }),
            ]),
            results: [
              {
                status: "violation",
                code: "column_grant_outside_intent",
                basis: "catalog",
                property: "grant_limit",
                evidence: [{ column: "notes" }],
              },
            ],
          });
          yield* sql(
            "revoke select(notes) on posts from public; alter policy feed on posts using(exists(select 1))",
          );
          expect(yield* check(2, ...focus)).toMatchObject({
            coverage: { unknown: 1, unknown_reasons: { unsupported_expression: 1 } },
            results: [{ status: "unknown", code: "unsupported_expression", basis: "incomplete" }],
          });
          const subject = `create or replace function auth.caller() returns uuid language plpgsql stable as $$
declare claim text := coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub');
begin return nullif(claim,'')::uuid; end $$;`;
          yield* sql(`drop policy feed on posts;
${subject}
alter policy mine on posts using(author_id=auth.caller());`);
          const own = "00000000-0000-0000-0000-000000000001";
          const other = "00000000-0000-0000-0000-000000000002";
          const observe = `begin;
insert into posts(author_id,published,title) values ('${own}',false,'own'),('${other}',false,'other');
set local role authenticated;
set local request.jwt.claims='{"sub":"${own}","alternate":"${other}"}';
select title from posts;
set local request.jwt.claim.sub='${other}';
select title from posts;
rollback`;
          expect((yield* sql(observe)).stdout.trim().split("\n").slice(-4)).toEqual([
            "own",
            "SET",
            "other",
            "ROLLBACK",
          ]);
          expect(yield* check(0, ...focus)).toMatchObject({ results: [{ code: "intent_proved" }] });
          yield* sql(subject.replace("->> 'sub'", "->> 'alternate'"));
          expect((yield* sql(observe)).stdout.trim().split("\n").slice(-4)).toEqual([
            "other",
            "SET",
            "other",
            "ROLLBACK",
          ]);
          expect(yield* check(2, ...focus)).toMatchObject({
            results: [{ code: "unsupported_expression" }],
          });
          yield* sql(`alter policy mine on posts using(author_id=(select auth.uid()));
alter function auth.uid() security definer;
create view feed as select title from posts;
grant select on feed to authenticated;`);
          expect(yield* check(2, ...focus)).toMatchObject({
            results: [
              {
                status: "unknown",
                next_action: "inspect_helper",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "dependency",
                    name: "auth.uid()",
                    condition: "security_definer",
                  }),
                ]),
              },
            ],
            other_routes: [{ kind: "owner_view", name: "public.feed" }],
          });
          yield* sql(`alter function auth.uid() security invoker;
create function titles() returns setof text language sql stable begin atomic select title from public.posts; end;
create schema internal;
create function internal.visible(flag boolean) returns boolean language sql immutable return flag;
create policy shared on posts for select to authenticated using(internal.visible(published));`);
          const surface = [...focus, "--surface", "database"];
          expect(yield* check(2, ...surface)).toMatchObject({
            results: [{ code: "intent_proved" }],
            other_routes: [
              { kind: "function", status: "pass", source: { columns: ["title"] } },
              { kind: "owner_view", status: "unknown", code: "different_execution_role" },
            ],
          });
          yield* sql("alter view feed set (security_invoker=true)");
          expect(yield* check(0, ...surface)).toMatchObject({
            other_routes: [
              { kind: "function", status: "pass" },
              { kind: "invoker_view", status: "pass" },
            ],
          });
          yield* sql(
            "create or replace function internal.visible(flag boolean) returns boolean language sql immutable return true",
          );
          expect(yield* check(2, ...surface)).toMatchObject({
            results: [{ code: "unsupported_expression" }],
            other_routes: [{ status: "unknown" }, { status: "unknown" }],
          });
          expect(yield* check(3, "--remote")).toMatchObject({
            results: [],
            errors: [{ code: "unsupported_target" }],
          });
          expect(yield* check(3, "--intent", "missing.toml")).toMatchObject({
            results: [],
            errors: [{ code: "intent_read_error" }],
          });
          expect((yield* sql("select count(*) from posts")).stdout.trim()).toBe("0");
          yield* fs.remove(file);
          yield* sql(`create role reader_a; create role reader_b; create table helper_docs(owner_role name);
grant select on helper_docs to reader_a,reader_b; alter table helper_docs enable row level security;
create function public.leaf_ok(who name) returns boolean language sql stable security invoker set search_path=pg_catalog as $$ select who=current_user $$;
create function public.shared_policy(who name) returns boolean language sql stable security invoker as $$ select public.leaf_ok(who) $$;
create policy nested on helper_docs for select to reader_a,reader_b using(public.shared_policy(owner_role));
revoke execute on function public.leaf_ok(name) from public; grant execute on function public.leaf_ok(name) to reader_a;
grant execute on function public.shared_policy(name) to reader_a,reader_b;`);
          expect(
            yield* check(
              2,
              "--identity",
              "postgres",
              "--operation",
              "select",
              "--role",
              "reader_a",
              "--role",
              "reader_b",
              "--table",
              "public.helper_docs",
            ),
          ).toMatchObject({
            results: expect.arrayContaining([
              expect.objectContaining({
                key: expect.objectContaining({ role: "reader_a" }),
                code: "caller_bound",
              }),
              expect.objectContaining({
                key: expect.objectContaining({ role: "reader_b" }),
                status: "unknown",
                next_action: "inspect_helper",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    condition: "helper_permission",
                    name: "public.shared_policy(name)",
                    via: ["public.leaf_ok(name)"],
                  }),
                ]),
              }),
            ]),
          });
          yield* sql(`create function public.cycle_a() returns boolean language sql stable security invoker as $$ select false $$;
create function public.cycle_b() returns boolean language plpgsql stable security invoker as $$ begin return public.cycle_a(); end $$;
create or replace function public.cycle_a() returns boolean language sql stable security invoker as $$ select public.cycle_b() $$;
create policy recursion on helper_docs for select to reader_a using(public.cycle_a());
create table internal.refs(owner_key name);
grant usage on schema internal to reader_a;
grant select on internal.refs to reader_a;
create function internal.decision(who name) returns boolean language sql stable as $$
  with private_body_marker as (select who=current_user as result) select result from private_body_marker
$$;
create function public.lookup_gate() returns boolean language sql stable as $$
  select internal.decision((select owner_key from internal.refs))
$$;
create policy lookup on helper_docs for select to reader_a using(public.lookup_gate());`);
          const lookupFocus = [
            "--identity",
            "postgres",
            "--operation",
            "select",
            "--schema",
            "public",
            "--table",
            "public.helper_docs",
            "--role",
            "reader_a",
          ];
          const unresolved = yield* check(2, ...lookupFocus);
          expect(JSON.stringify(unresolved)).not.toContain("private_body_marker");
          expect(unresolved).toMatchObject({
            coverage: {
              unknown: 1,
              unknown_dependencies: { helper_cycle: 1, helper_cte: 1 },
              unknown_with_required_row: 0,
            },
            results: expect.arrayContaining([
              expect.objectContaining({
                status: "unknown",
                evidence: expect.arrayContaining([
                  expect.objectContaining({ condition: "helper_cycle" }),
                  expect.objectContaining({
                    condition: "helper_cte",
                    name: "public.lookup_gate()",
                    via: ["internal.decision(name)"],
                  }),
                ]),
              }),
            ]),
          });
          const admin = yield* connectReference(Number(addr.split(":")[1]));
          const reader = yield* connectReference(Number(addr.split(":")[1]));
          const needsRef = `create or replace function internal.decision(who name) returns boolean language sql stable as $$
            with config as (select false as disabled)
            select case when (select disabled from config) then false else
              (with permitted as materialized (select owner_key from internal.refs where owner_key=who)
               select exists(select owner_key from permitted) and (select bool_or(owner_key=current_user) from permitted))
            end $$;`;
          yield* admin(`drop policy recursion on helper_docs; drop policy nested on helper_docs;
insert into helper_docs values ('reader_b'); ${needsRef}`);
          yield* reader("set role reader_a");
          const visible = "select owner_role from helper_docs";
          expect((yield* reader(visible)).rows).toEqual([]);
          const required = expect.objectContaining({
            kind: "required_row",
            schema: "internal",
            table: "refs",
            phase: "using",
          });
          expect(yield* check(2, ...lookupFocus)).toMatchObject({
            coverage: { unknown: 1, unknown_with_required_row: 1 },
            results: [{ status: "unknown", evidence: expect.arrayContaining([required]) }],
          });
          yield* admin("insert into internal.refs values ('reader_a')");
          expect((yield* reader(visible)).rows).toEqual([{ owner_role: "reader_b" }]);
          yield* admin(
            "delete from internal.refs; create policy alternative on helper_docs for select to reader_a using(true)",
          );
          expect((yield* reader(visible)).rows).toEqual([{ owner_role: "reader_b" }]);
          expect(yield* check(2, ...lookupFocus)).toMatchObject({
            coverage: { unknown: 1, unknown_with_required_row: 0 },
            results: [{ status: "unknown", evidence: expect.not.arrayContaining([required]) }],
          });
          yield* admin(`drop policy alternative on helper_docs;
create or replace function internal.decision(who name) returns boolean language sql stable as $$
 with permitted as (select count(*) as n from internal.refs) select exists(select 1 from permitted) $$`);
          expect((yield* reader(visible)).rows).toEqual([{ owner_role: "reader_b" }]);
          expect(yield* check(2, ...lookupFocus)).toMatchObject({
            results: [{ status: "unknown", evidence: expect.not.arrayContaining([required]) }],
          });
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "checks direct and joined membership against the declared keys",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { sql, cwd, fs, path, addr } = yield* project(host);
          yield* sql(`create role customer;
create table members(team_id uuid,user_id name, active boolean);
create table papers(team_id uuid,title text);
create table projects(id integer,org_id uuid);
create table reports(project_id integer,title text);
grant select on members,papers,projects,reports to customer;
grant update(active) on members to customer;
grant update(team_id,title) on papers to customer;
alter table papers enable row level security;
alter table reports enable row level security;
create policy team on papers for select using(exists(select 1 from members m where m.team_id=papers.team_id and m.user_id=current_user and m.active));
create policy edit on papers for update using(exists(select 1 from members m where m.team_id=papers.team_id and m.user_id=current_user and m.active));
create policy team2 on reports for select using(exists(select 1 from projects p join members m on m.team_id=p.org_id where p.id=reports.project_id and m.user_id=current_user and m.active));
insert into members values ('00000000-0000-0000-0000-000000000001','customer',true),('00000000-0000-0000-0000-000000000001','customer',true),('00000000-0000-0000-0000-000000000002','customer',false);
insert into papers values ('00000000-0000-0000-0000-000000000001','draft'),('00000000-0000-0000-0000-000000000002','inactive'),('00000000-0000-0000-0000-000000000003','missing');
insert into projects select row_number() over (order by title),team_id from papers;
insert into reports select id,title from projects join papers on org_id=team_id;`);
          yield* fs.writeFileString(
            path.join(cwd, "supabase", "rls-check.toml"),
            `[[relationship]]
name="team"
read_only=true
table="public.members"
key="team_id"
subject="user_id"
active="active"

[[relationship]]
name="project_team"
table="public.members"
key="team_id"
subject="user_id"
active="active"
via={table="public.projects", id="id", key="org_id"}

[[rule]]
table="public.papers"
role="customer"
select="member_of(team_id, team)"

[[rule]]
table="public.papers"
role="customer"
update="member_of(team_id, team)"
immutable=["team_id"]

[[rule]]
table="public.reports"
role="customer"
select="member_of(project_id, project_team)"`,
          );
          const check = Effect.fnUntraced(function* (exit: number, operation = "select") {
            const run = yield* runSupabaseEffect(
              [
                "db",
                "rls",
                "check",
                "--identity",
                "postgres",
                "--role",
                "customer",
                "--table",
                "public.papers",
                "--table",
                "public.reports",
                "--operation",
                operation,
                "--output-format",
                "json",
              ],
              { cwd },
            );
            expect(run.exitCode, run.stderr + run.stdout).toBe(exit);
            return yield* decode(run.stdout);
          });
          const visible = `set role customer;select title from papers union all select title from reports`;
          expect((yield* sql(visible)).stdout.trim().split("\n").slice(-2)).toEqual([
            "draft",
            "draft",
          ]);
          expect(yield* check(1)).toMatchObject({
            dependency_limits: [{ status: "violation", table: "members", writes: ["update"] }],
            results: [
              {
                code: "membership_required",
                relationship: { dependencies: [{ table: "members", writes: ["update"] }] },
              },
              {
                code: "membership_required",
                relationship: { dependencies: [{ table: "members" }, { table: "projects" }] },
              },
            ],
          });
          const direct = `create or replace function team_member(uuid) returns boolean language sql stable set search_path=pg_catalog as $$
 select exists(select 1 from public.members m where m.team_id=$1 and m.user_id=current_user and m.active) $$;`;
          const linked = `create or replace function project_member(integer) returns boolean language plpgsql stable set search_path=pg_catalog as $$
 begin return exists(select 1 from public.members m where m.team_id=(select p.org_id from public.projects p where p.id=$1) and m.user_id=current_user and m.active); end; $$;`;
          yield* sql(`revoke update(active) on members from customer;
${direct}
${linked}
alter policy team on papers using(team_member(team_id));
alter policy edit on papers using(team_member(team_id));
alter policy team2 on reports using(project_member(project_id));`);
          expect((yield* sql(visible)).stdout.trim().split("\n").slice(-2)).toEqual([
            "draft",
            "draft",
          ]);
          expect(yield* check(0)).toMatchObject({
            dependency_limits: [{ status: "pass", table: "members", writes: [] }],
            results: [{ code: "membership_required" }, { code: "membership_required" }],
          });
          const cteMember = `create or replace function team_member(uuid) returns boolean language sql stable set search_path=pg_catalog as $$
 with candidates as (select m.team_id from public.members m where m.team_id=$1 and m.user_id=current_user and m.active and length(m.user_id::text)>0)
 select exists(select 1 from candidates) and (select count(*) from candidates)>0 $$;`;
          yield* sql(cteMember);
          expect((yield* sql(visible)).stdout.trim().split("\n").slice(-2)).toEqual([
            "draft",
            "draft",
          ]);
          expect(yield* check(0)).toMatchObject({
            results: [{ code: "membership_required" }, { code: "membership_required" }],
          });
          yield* sql(cteMember.replace(" and m.active", ""));
          expect(yield* check(2)).toMatchObject({
            results: [{ code: "membership_unverified" }, { code: "membership_required" }],
          });
          yield* sql(cteMember);
          const qualified = `create or replace function public.project_member(integer) returns boolean language plpgsql stable security invoker set search_path=pg_catalog as $$
 begin return public.team_member((select p.org_id from public.projects p where p.id=$1)); end; $$;`;
          yield* sql(
            `${qualified}\nalter policy team2 on reports using(public.project_member(project_id));`,
          );
          expect((yield* sql(visible)).stdout.trim().split("\n").slice(-2)).toEqual([
            "draft",
            "draft",
          ]);
          expect(yield* check(0)).toMatchObject({
            results: [{ code: "membership_required" }, { code: "membership_required" }],
          });
          yield* sql(qualified.replace("p.id=$1", "p.id=3"));
          expect(yield* check(2)).toMatchObject({
            results: expect.arrayContaining([
              expect.objectContaining({ code: "membership_unverified" }),
            ]),
          });
          yield* sql(`${linked}\nalter policy team2 on reports using(project_member(project_id));`);
          expect(yield* check(1, "update")).toMatchObject({
            results: [{ code: "membership_required" }, { code: "no_grant" }],
            transitions: [{ status: "review", code: "membership_not_immutable" }],
          });
          const reader = yield* connectReference(Number(addr.split(":")[1]));
          const writer = yield* connectReference(Number(addr.split(":")[1]));
          yield* reader("set role customer");
          yield* writer("update members set active=true");
          const moved = yield* reader(
            "update papers set team_id='00000000-0000-0000-0000-000000000002' where title='draft' returning title",
          );
          expect(moved.rows).toEqual([{ title: "draft" }]);
          expect((yield* writer("select team_id from papers where title='draft'")).rows).toEqual([
            { team_id: "00000000-0000-0000-0000-000000000002" },
          ]);
          yield* writer("revoke update(team_id) on papers from customer");
          expect(yield* check(0, "update")).toMatchObject({
            transitions: [{ status: "pass", code: "no_column_update" }],
          });
          const drafts = "select title from papers where title='draft'";
          yield* reader("begin isolation level repeatable read");
          expect((yield* reader(drafts)).rows).toEqual([{ title: "draft" }]);
          yield* writer("update members set active=false");
          expect((yield* reader(drafts)).rows).toEqual([{ title: "draft" }]);
          yield* reader("commit");
          expect((yield* reader(drafts)).rows).toEqual([]);
          yield* sql(
            "alter policy team2 on reports using(exists(select 1 from projects p cross join members m where p.id=reports.project_id and m.user_id=current_user and m.active))",
          );
          expect(yield* check(2)).toMatchObject({
            results: [{ status: "pass" }, { status: "unknown", code: "membership_unverified" }],
          });
          expect((yield* sql(visible)).stdout.trim()).toBe("SET");
          yield* sql(`${direct.replace(" and m.active", "")}
alter policy team2 on reports using(project_member(project_id));
${linked.replace("p.id=$1", "p.id=3")}`);
          expect(yield* check(2)).toMatchObject({
            results: [{ code: "membership_unverified" }, { code: "membership_unverified" }],
          });
          expect((yield* reader(drafts)).rows).toEqual([{ title: "draft" }]);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "binds a membership helper to the signed-in subject and the numeric team key",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, cwd, addr, sql } = yield* project(host);
          const alice = "00000000-0000-0000-0000-000000000001";
          const bob = "00000000-0000-0000-0000-000000000002";
          const member = "public.can_read(team_id, (select auth.uid()))";
          yield* sql(`create role authenticated;
create schema auth;
grant usage on schema auth to authenticated;
create function auth.uid() returns uuid language sql stable as $$SELECT nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
create table members(team_id bigint, user_id uuid, active boolean);
create table docs(team_id bigint, author_id uuid, title text);
insert into members values (1,'${alice}',true),(2,'${bob}',true);
insert into docs values (1,'${alice}','first'),(2,'${bob}','second');
grant select on members, docs to authenticated;
alter table docs enable row level security;
create function public.team_member(bigint,uuid) returns boolean language sql stable set search_path=pg_catalog as $$
  with allowed as (select m.team_id from public.members m where m.team_id=$1 and m.user_id=$2 and m.active)
  select exists(select 1 from allowed)
$$;
create function public.can_read(bigint,uuid) returns boolean language sql stable as $$select public.team_member($1,$2)$$;
grant insert,delete on docs to authenticated;
create policy team on docs for select using (${member} and title is not null);
create policy add_doc on docs for insert with check (${member});
create policy remove_doc on docs for delete using (${member});`);
          yield* fs.writeFileString(
            path.join(cwd, "supabase", "rls-check.toml"),
            `[[relationship]]
name="team"
table="public.members"
key="team_id"
subject="user_id"
active="active"

[[rule]]
table="public.docs"
role="authenticated"
select="member_of(team_id, team)"

[[rule]]
table="public.docs"
role="authenticated"
insert="member_of(team_id, team)"

[[rule]]
table="public.docs"
role="authenticated"
delete="member_of(team_id, team)"`,
          );
          const reader = yield* connectReference(Number(addr.split(":")[1]));
          yield* reader("set role authenticated");
          yield* reader(`set request.jwt.claim.sub='${alice}'`);
          const visible = "select title from docs order by title";
          const check = Effect.fnUntraced(function* (exit: number, operation = "select") {
            const run = yield* runSupabaseEffect(
              [
                "db",
                "rls",
                "check",
                "--identity",
                "supabase",
                "--table",
                "public.docs",
                "--role",
                "authenticated",
                "--operation",
                operation,
                "--output-format",
                "json",
              ],
              { cwd },
            );
            expect(run.exitCode, run.stderr + run.stdout).toBe(exit);
            return yield* decode(run.stdout);
          });
          const required = { results: [{ status: "pass", code: "membership_required" }] };
          const unverified = { results: [{ status: "unknown", code: "membership_unverified" }] };
          expect((yield* reader(visible)).rows).toEqual([{ title: "first" }]);
          expect(yield* check(0)).toMatchObject(required);
          yield* sql(
            "alter policy team on docs using (exists(select 1 from members m where m.team_id=docs.team_id and m.user_id=auth.uid() and m.active))",
          );
          expect((yield* reader(visible)).rows).toEqual([{ title: "first" }]);
          expect(yield* check(0)).toMatchObject(required);
          yield* sql("alter policy team on docs using (public.can_read(team_id, author_id))");
          const both = [{ title: "first" }, { title: "second" }];
          expect((yield* reader(visible)).rows).toEqual(both);
          expect(yield* check(2)).toMatchObject(unverified);
          yield* sql(`alter policy team on docs using (${member} or title='second')`);
          expect((yield* reader(visible)).rows).toEqual(both);
          expect(yield* check(2)).toMatchObject(unverified);

          expect(yield* check(0, "insert")).toMatchObject({
            results: [
              {
                code: "membership_required",
                evidence: expect.arrayContaining([
                  expect.objectContaining({ phase: "check", name: "add_doc" }),
                ]),
              },
            ],
          });
          expect(
            (yield* reader("insert into docs(team_id,title) values (1,'third')")).rowCount,
          ).toBe(1);
          const otherTeam = `insert into docs values (2,'${bob}','fourth')`;
          expect(yield* Effect.flip(reader(otherTeam))).toMatchObject({ cause: { code: "42501" } });
          yield* sql(
            "alter policy add_doc on docs with check (public.can_read(team_id, author_id))",
          );
          expect((yield* reader(otherTeam)).rowCount).toBe(1);
          expect(yield* check(2, "insert")).toMatchObject(unverified);

          expect(yield* check(0, "delete")).toMatchObject({
            results: [
              {
                code: "membership_required",
                evidence: expect.arrayContaining([
                  expect.objectContaining({ phase: "using", name: "remove_doc" }),
                ]),
              },
            ],
          });
          expect((yield* reader("delete from docs")).rowCount).toBe(2);
          expect((yield* sql(visible)).stdout.trim().split("\n")).toEqual(["fourth", "second"]);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "compares the CLI with independent Postgres statements and stored rows",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { addr, cwd } = yield* project(host);
          const expected = yield* observeReference(Number(addr.split(":")[1]));
          const run = yield* runSupabaseEffect(
            [
              "db",
              "rls",
              "check",
              "--output-format",
              "json",
              `--remote=postgresql://catalog_reader:fixture@${addr}/postgres?sslmode=disable`,
              "--role",
              "alice",
              "--role",
              "auditor",
            ],
            { cwd },
          );
          expect(run.exitCode, run.stderr + run.stdout.slice(0, 1000)).toBe(1);
          const report = yield* Schema.decodeEffect(
            Schema.fromJsonString(
              Schema.Struct({
                exit_code: Schema.Finite,
                results: Schema.Array(
                  Schema.Struct({
                    key: Schema.Struct({
                      schema: Schema.String,
                      table: Schema.String,
                      role: Schema.String,
                      operation: Schema.String,
                    }),
                    status: Schema.String,
                    code: Schema.String,
                  }),
                ),
              }),
            ),
          )(run.stdout);
          expect(report.exit_code).toBe(1);
          for (const row of expected) {
            const matches = report.results.filter(
              (r) =>
                r.key.table === row.key.table &&
                r.key.role === row.key.role &&
                r.key.operation === row.key.operation,
            );
            expect(matches, row.key.table).toEqual([row]);
          }
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "proves caller-bound access through an owner-run membership helper",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { addr, cwd, sql } = yield* project(host);
          const port = Number(addr.split(":")[1]);
          const reader = yield* connectReference(port);
          const own = "00000000-0000-0000-0000-000000000011";
          const other = "00000000-0000-0000-0000-000000000022";
          yield* sql(`create role anon;
create role authenticated;
create schema auth;
create type public.access_level as enum ('viewer', 'editor');
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
create table public.memberships(project_id uuid not null, member_id uuid not null, level public.access_level not null);
insert into public.memberships values ('${own}', '${own}', 'editor');
create table public.docs(project_id uuid not null, title text not null);
insert into public.docs values ('${own}', 'owned'), ('${other}', 'other');
grant select on public.docs to anon, authenticated;
create function public.can_access(project_arg uuid, minimum public.access_level default 'viewer')
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from memberships m
    where m.project_id = project_arg
      and m.member_id = auth.uid()
      and case m.level when 'viewer' then 1 when 'editor' then 2 end >=
          case minimum when 'viewer' then 1 when 'editor' then 2 end
  )
$$;
revoke execute on function auth.uid() from public;
grant execute on function auth.uid() to postgres;
grant execute on function public.can_access(uuid, public.access_level) to authenticated;
alter table public.docs enable row level security;
create policy member_docs on public.docs for select using (public.can_access(project_id));`);

          yield* reader("set role authenticated");
          yield* reader(`set request.jwt.claim.sub = '${own}'`);
          expect((yield* reader("select title from public.docs order by title")).rows).toEqual([
            { title: "owned" },
          ]);
          yield* reader(`set request.jwt.claim.sub = '${other}'`);
          expect((yield* reader("select title from public.docs order by title")).rows).toEqual([]);

          yield* reader("reset role");
          expect((yield* reader("select count(*)::int as count from public.docs")).rows).toEqual([
            { count: 2 },
          ]);
          yield* reader("set role authenticated");
          yield* reader("reset request.jwt.claim.sub");
          yield* reader("set role anon");
          expect((yield* reader("select title from public.docs")).rows).toEqual([]);

          const check = Effect.fnUntraced(function* (role: string) {
            const run = yield* runSupabaseEffect(
              [
                "db",
                "rls",
                "check",
                "--identity",
                "supabase",
                "--table",
                "public.docs",
                "--role",
                role,
                "--operation",
                "select",
                "--output-format",
                "json",
              ],
              { cwd },
            );
            return { run, report: yield* decode(run.stdout) };
          });
          const authenticated = yield* check("authenticated");
          expect(authenticated.run.exitCode, authenticated.run.stderr).toBe(0);
          expect(authenticated.report).toMatchObject({
            results: [{ status: "pass", code: "related_caller_bound" }],
          });

          const anonymous = yield* check("anon");
          expect(anonymous.run.exitCode, anonymous.run.stderr).toBe(0);
          expect(anonymous.report).toMatchObject({
            results: [{ status: "denied", code: "policy_closed" }],
          });
          yield* sql(`create table public.link_table(ref uuid not null, team_id uuid not null);
insert into public.link_table values ('${own}', '00000000-0000-0000-0000-000000000044'), ('${other}', '00000000-0000-0000-0000-000000000055');
insert into public.memberships values ('00000000-0000-0000-0000-000000000044', '${own}', 'editor');
grant select on public.link_table to authenticated, anon;
alter policy member_docs on public.docs using (exists (select 1 from public.link_table l where l.ref = docs.project_id and public.can_access(l.team_id)));`);
          yield* reader("set role authenticated");
          yield* reader(`set request.jwt.claim.sub = '${own}'`);
          expect((yield* reader("select title from public.docs order by title")).rows).toEqual([
            { title: "owned" },
          ]);
          const correlated = yield* check("authenticated");
          expect(correlated.run.exitCode, correlated.run.stderr + correlated.run.stdout).toBe(0);
          expect(correlated.report).toMatchObject({
            results: [
              {
                status: "pass",
                code: "related_caller_bound",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "caller_link",
                    via_lookup: true,
                    column: "project_id",
                  }),
                ]),
              },
            ],
          });
          yield* sql(
            `alter policy member_docs on public.docs using (exists (select count(*) from public.link_table l where l.ref = docs.project_id and public.can_access(l.team_id)));`,
          );
          yield* reader(`set request.jwt.claim.sub = '${other}'`);
          expect((yield* reader("select title from public.docs order by title")).rows).toEqual([
            { title: "other" },
            { title: "owned" },
          ]);
          const aggregate = yield* check("authenticated");
          expect(aggregate.run.exitCode, aggregate.run.stderr + aggregate.run.stdout).toBe(2);
          expect(aggregate.report).toMatchObject({ results: [{ status: "unknown" }] });
          yield* reader("reset role");
          yield* reader("reset request.jwt.claim.sub");
          yield* reader("set role anon");
          expect((yield* reader("select count(*)::int as count from public.docs")).rows).toEqual([
            { count: 2 },
          ]);
          const anonymousAggregate = yield* check("anon");
          expect(anonymousAggregate.run.exitCode).toBe(2);
          expect(anonymousAggregate.report).toMatchObject({ results: [{ status: "unknown" }] });
          yield* sql(
            `alter policy member_docs on public.docs using (public.can_access(project_id) or title = 'other')`,
          );
          yield* reader("set role authenticated");
          yield* reader(`set request.jwt.claim.sub = '${other}'`);
          expect((yield* reader("select title from public.docs order by title")).rows).toEqual([
            { title: "other" },
          ]);
          const alternative = yield* check("authenticated");
          expect(alternative.run.exitCode, alternative.run.stderr).toBe(2);
          expect(alternative.report).toMatchObject({
            results: [{ status: "unknown", code: "unsupported_expression" }],
          });
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "requires the gateway subject on every branch of an account lookup",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { addr, cwd, sql, fs, path } = yield* project(host);
          const account = "00000000-0000-0000-0000-000000000022";
          const other = "00000000-0000-0000-0000-000000000033";
          const sub = `coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')`;
          const lookup = `create or replace function public.account_id() returns bigint language sql stable as $$
 select case when ${sub} = '${other}'
 then (select account from account_map where subject_text=${sub})
 else (select account from public.account_map where subject_id=(${sub})::uuid) end
$$;`;
          yield* sql(`create role authenticated;
create table account_map(account bigint, subject_text text, subject_id uuid);
insert into account_map values (10,'${other}',null), (20,'second','${account}');
create table docs(account bigint, title text);
insert into docs values (10,'first'), (20,'second');
grant select on docs,account_map to authenticated;
alter table docs enable row level security;
${lookup}
create policy omitted on docs for select;
create policy account_docs on docs for select using(account=public.account_id());`);
          const read = yield* connectReference(Number(addr.split(":")[1]));
          yield* read("set role authenticated");
          const visible = "select title from docs order by title";
          const check = Effect.fnUntraced(function* (code: number, ...flags: string[]) {
            const run = yield* runSupabaseEffect(
              [
                "db",
                "rls",
                "check",
                ...flags,
                "--identity",
                "supabase",
                "--table",
                "public.docs",
                "--role",
                "authenticated",
                "--operation",
                "select",
                "--output-format",
                "json",
              ],
              { cwd },
            );
            expect(run.exitCode, run.stderr + run.stdout).toBe(code);
            return yield* decode(run.stdout);
          });
          yield* read(`set request.jwt.claims='{"sub":"${other}"}'`);
          expect((yield* read(visible)).rows).toEqual([{ title: "first" }]);
          yield* read(`set request.jwt.claims='{"sub":"${account}"}'`);
          expect((yield* read(visible)).rows).toEqual([{ title: "second" }]);
          expect(yield* check(0)).toMatchObject({
            results: [
              {
                status: "pass",
                code: "related_caller_bound",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "caller_link",
                    subject: "subject_id",
                    key: "account",
                  }),
                  expect.objectContaining({
                    kind: "caller_link",
                    subject: "subject_text",
                    key: "account",
                  }),
                ]),
              },
            ],
          });
          const maximum = path.join(cwd, "maximum.toml");
          yield* fs.writeFileString(
            maximum,
            `[[rule]]
table="public.docs"
role="authenticated"
select="false"`,
          );
          expect(yield* check(2, "--intent", maximum)).toMatchObject({
            results: [{ property: "row_limit", status: "unknown", code: "unsupported_expression" }],
          });
          const baseline = path.join(cwd, "mapping.json");
          yield* check(0, "--snapshot", baseline);
          expect(yield* check(2, "--base", baseline)).toMatchObject({
            changes: expect.arrayContaining([
              expect.objectContaining({ kind: "policy", phase: "using", status: "unknown" }),
            ]),
          });
          yield* sql(
            "create schema alternate; create table alternate.account_map(account bigint,subject_text text)",
          );
          expect(yield* check(2)).toMatchObject({ results: [{ status: "unknown" }] });
          yield* sql(
            `drop table alternate.account_map; ${lookup.replace("subject_id=(" + sub + ")::uuid", "account=10")}`,
          );
          expect((yield* read(visible)).rows).toEqual([{ title: "first" }]);
          expect(yield* check(2)).toMatchObject({ results: [{ status: "unknown" }] });
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "binds relational RLS helpers through a volatile key to the JWT subject",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { addr, cwd, sql } = yield* project(host);
          const port = Number(addr.split(":")[1]);
          const admin = yield* connectReference(port);
          const reader = yield* connectReference(port);
          const own = "00000000-0000-0000-0000-000000000011";
          const other = "00000000-0000-0000-0000-000000000022";
          const subject = `create or replace function auth.subject() returns uuid language plpgsql stable as $$
declare claim text := coalesce(nullif(current_setting('request.jwt.claim.sub', true), ''), nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'sub');
begin return nullif(claim,'')::uuid; end $$;`;
          yield* sql(`create role authenticated;
create schema auth;
grant usage on schema auth to authenticated;
${subject}
create table public.projects(id bigint primary key, team_id bigint not null,meta jsonb not null);
create table public.memberships(team_id bigint not null, user_id uuid not null);
create view public.access_view as select team_id, user_id from public.memberships;
create table public.docs(project_id bigint not null, author_id uuid not null, title text not null);
grant select on public.projects, public.memberships, public.access_view, public.docs to authenticated;
create function public.admits(team_arg bigint, who uuid) returns boolean language sql stable as $$
  with allowed as (select m.team_id from public.access_view m where m.user_id=who and m.team_id=team_arg)
  select exists(select 1 from allowed)
$$;
create function public.can_use(project_arg bigint, who uuid default auth.subject()) returns boolean language sql stable as $$
  select public.admits((select team_id from public.projects where id=project_arg), who)
$$;
create function public.key_of(x bigint) returns bigint language sql volatile as $$
  select coalesce((p.meta->>'alias')::bigint,p.id) from public.projects p where p.id=x
$$;
alter table public.docs enable row level security;
create policy caller_bound on public.docs for select to authenticated using(public.can_use(public.key_of(project_id)));
insert into public.projects values (10,1,'{"alias":20}'), (20,1,'{}'), (30,2,'{}');
insert into public.memberships values (1,'${own}'), (2,'${other}');
insert into public.docs values (10,'${own}','own'),(30,'${other}','other');`);
          yield* reader("set role authenticated");
          yield* reader(`set request.jwt.claims='{"sub":"${own}"}'`);
          const visible = yield* reader("select title from public.docs order by title");
          expect(visible.rows).toEqual([{ title: "own" }]);

          const args = [
            "db",
            "rls",
            "check",
            "--output-format",
            "json",
            "--role",
            "authenticated",
            "--operation",
            "select",
            "--table",
            "public.docs",
            `--remote=postgresql://postgres:postgres@${addr}/postgres?sslmode=disable`,
          ];
          const runCheck = Effect.fnUntraced(function* () {
            const run = yield* runSupabaseEffect([...args, "--identity", "supabase"], { cwd });
            const report = yield* decode(run.stdout);
            return { run, report };
          });
          const proved = yield* runCheck();
          expect(proved.run.exitCode, proved.run.stderr + proved.run.stdout).toBe(0);
          expect(proved.report).toMatchObject({
            intent_file: null,
            target: { profile: "supabase" },
            results: [
              {
                status: "pass",
                code: "related_caller_bound",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "caller_link",
                    schema: "public",
                    table: "access_view",
                    column: "project_id",
                    subject: "user_id",
                    key: "team_id",
                    default_subject: true,
                    via_lookup: true,
                  }),
                ]),
              },
            ],
          });

          yield* admin(
            "alter policy caller_bound on public.docs using(public.can_use(project_id))",
          );
          const direct = yield* runCheck();
          expect(direct.run.exitCode, direct.run.stderr + direct.run.stdout).toBe(0);
          expect(direct.report).toMatchObject({
            results: [{ status: "pass", code: "related_caller_bound" }],
          });
          yield* admin(
            `alter policy caller_bound on public.docs using(public.can_use((select p.id from public.projects p where p.id=docs.project_id)))`,
          );
          const scalar = yield* runCheck();
          expect(scalar.run.exitCode, scalar.run.stderr + scalar.run.stdout).toBe(0);
          expect(scalar.report).toMatchObject({
            results: [{ status: "pass", code: "related_caller_bound" }],
          });
          yield* admin(
            "alter policy caller_bound on public.docs using(public.can_use(public.key_of(project_id)))",
          );
          const generic = yield* runSupabaseEffect(args, { cwd });
          expect(generic.exitCode, generic.stderr).toBe(2);
          expect(yield* decode(generic.stdout)).toMatchObject({
            target: { profile: "postgres" },
            results: [{ status: "unknown" }],
          });

          yield* admin(
            "alter policy caller_bound on public.docs using(public.can_use(public.key_of(project_id)) or title='other')",
          );
          const read = "select title from public.docs order by title";
          const both = [{ title: "other" }, { title: "own" }];
          expect((yield* reader(read)).rows).toEqual(both);
          const alternative = yield* runCheck();
          expect(alternative.run.exitCode, alternative.run.stderr + alternative.run.stdout).toBe(2);
          expect(alternative.report).toMatchObject({ results: [{ status: "unknown" }] });

          yield* admin(
            "alter policy caller_bound on public.docs using(public.can_use(project_id, author_id))",
          );
          expect((yield* reader(read)).rows).toEqual(both);
          expect((yield* runCheck()).report).toMatchObject({ results: [{ status: "unknown" }] });

          const either = `alter policy caller_bound on public.docs using(
            author_id=coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),
               nullif(current_setting('request.jwt.claims',true),'')::jsonb->>'sub')::uuid
            or public.can_use(project_id))`;
          yield* admin(either);
          expect((yield* reader(read)).rows).toEqual([{ title: "own" }]);
          expect((yield* runCheck()).report).toMatchObject({
            results: [
              {
                status: "pass",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "direct_caller",
                    column: "author_id",
                    alternative: true,
                  }),
                  expect.objectContaining({
                    kind: "caller_link",
                    column: "project_id",
                    alternative: true,
                  }),
                ]),
              },
            ],
          });
          yield* admin(either.replace("->>'sub'", "->>'other'"));
          yield* reader(`set request.jwt.claims='{"sub":"${own}","other":"${other}"}'`);
          expect((yield* reader(read)).rows).toEqual(both);
          expect((yield* runCheck()).report).toMatchObject({ results: [{ status: "unknown" }] });

          yield* admin(
            "alter policy caller_bound on public.docs using(public.can_use(public.key_of(project_id)))",
          );
          yield* admin(
            `create or replace function auth.subject() returns uuid language plpgsql stable as $$ begin return '${other}'; end $$`,
          );
          expect((yield* reader("select title from public.docs order by title")).rows).toEqual([
            { title: "other" },
          ]);
          const wrongSubject = yield* runCheck();
          expect(wrongSubject.run.exitCode, wrongSubject.run.stderr + wrongSubject.run.stdout).toBe(
            2,
          );
          expect(wrongSubject.report).toMatchObject({ results: [{ status: "unknown" }] });

          yield* admin(`${subject}
create or replace view public.access_view as select team_id, user_id, user_id as who from public.memberships;
grant select on public.access_view to authenticated;`);
          expect((yield* reader(read)).rows).toEqual(both);
          const shadowed = yield* runCheck();
          expect(shadowed.run.exitCode, shadowed.run.stderr + shadowed.run.stdout).toBe(2);
          expect(shadowed.report).toMatchObject({ results: [{ status: "unknown" }] });

          yield* admin(`alter table docs alter column project_id drop not null;
insert into docs values(null,'${other}','shared');
alter policy caller_bound on docs using(project_id is null or public.can_use(project_id));
grant update(title),delete on docs to authenticated;
create policy edit on docs for update using(project_id is null or public.can_use(project_id));
create policy remove on docs for delete using(project_id is null or public.can_use(project_id));`);
          const ops = args.filter((a) => a !== "--operation" && a !== "select");
          const all = yield* runSupabaseEffect([...ops, "--identity", "supabase"], { cwd });
          expect(all.exitCode, all.stderr).toBe(1);
          expect(yield* decode(all.stdout)).toMatchObject({
            coverage: { reviews: 3, unknown: 0 },
            results: expect.arrayContaining(
              ["select", "delete", "update"].map((operation) =>
                expect.objectContaining({
                  key: expect.objectContaining({ operation }),
                  status: "review",
                  code: "nullable_alternative",
                  evidence: expect.arrayContaining([
                    expect.objectContaining({ kind: "sufficient_condition", column: "project_id" }),
                  ]),
                }),
              ),
            ),
          });
          expect(
            (yield* reader("update docs set title='edited' where project_id is null")).rowCount,
          ).toBe(1);
          yield* admin(
            "create policy limited on docs as restrictive for select using(project_id is not null)",
          );
          expect((yield* reader(read)).rows).toEqual(both);
          expect((yield* runCheck()).report).toMatchObject({ results: [{ status: "unknown" }] });
          yield* admin("drop policy limited on docs");
          expect((yield* reader("delete from docs where project_id is null")).rowCount).toBe(1);
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "uses PostgreSQL overload resolution for a NULL argument in an enum helper",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { addr, cwd, sql } = yield* project(host);
          yield* sql(`create role reader_a;
create type mood as enum ('calm', 'alert');
create table docs(owner_role name, state mood);
insert into docs values ('reader_a', 'calm'), ('reader_b', 'calm');
create table public_docs(owner_role name, state mood);
insert into public_docs values ('reader_a', 'calm'), ('reader_b', 'calm');
grant select on docs,public_docs to reader_a;
alter table docs enable row level security;
alter table public_docs enable row level security;
create function public.pick(who name, state mood, choice text) returns boolean language sql stable set search_path=pg_catalog as $$ select who=current_user $$;
create function public.pick(who name, state mood, choice boolean) returns boolean language sql stable set search_path=pg_catalog as $$ select true $$;
create function public.can_read(who name, state mood) returns boolean language sql stable set search_path=pg_catalog as $$ select public.pick(who,state,null) $$;
grant execute on function public.pick(name,mood,text), public.pick(name,mood,boolean), public.can_read(name,mood) to reader_a;
create policy caller on docs for select using(public.can_read(owner_role,state));
create policy public_read on public_docs for select using(true);`);
          const reader = yield* connectReference(Number(addr.split(":")[1]));
          yield* reader("set role reader_a;");
          expect((yield* reader("select owner_role from docs order by owner_role")).rows).toEqual([
            { owner_role: "reader_a" },
          ]);
          expect(
            (yield* reader("select owner_role from public_docs order by owner_role")).rows,
          ).toEqual([{ owner_role: "reader_a" }, { owner_role: "reader_b" }]);

          const run = yield* runSupabaseEffect(
            [
              "db",
              "rls",
              "check",
              "--output-format",
              "json",
              `--remote=postgresql://postgres:postgres@${addr}/postgres?sslmode=disable`,
              "--role",
              "reader_a",
              "--operation",
              "select",
            ],
            { cwd },
          );
          expect(run.exitCode, run.stderr + run.stdout).toBe(1);
          expect(yield* decode(run.stdout)).toMatchObject({
            results: expect.arrayContaining([
              expect.objectContaining({
                key: expect.objectContaining({ table: "docs" }),
                status: "pass",
                code: "caller_bound",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    kind: "policy",
                    name: "caller",
                    condition: "role_match",
                  }),
                ]),
              }),
              expect.objectContaining({
                key: expect.objectContaining({ table: "public_docs" }),
                status: "review",
                code: "unbound_access",
              }),
            ]),
          });
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "checks array membership helpers against null identity assumptions and real row visibility",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { fs, path, cwd, addr, sql } = yield* project(host);
          yield* sql(`create role anon;
create role authenticated;
create schema auth;
grant usage on schema auth to authenticated;
create function auth.uid() returns uuid language sql stable as $$SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid$$;
create function public.optional_identity() returns text language sql stable as $$SELECT nullif(current_setting('request.jwt.claim.alt', true), '')$$;
create table public.teams(team_id text);
create table public.membership(member text, team text, enabled boolean);
insert into public.teams values ('team-a'), ('team-b'), ('foreign');
insert into public.membership values ('00000000-0000-0000-0000-000000000001', 'team-a', true), ('00000000-0000-0000-0000-000000000001', 'team-b', false);
grant select on public.teams to anon, authenticated;
alter table public.teams enable row level security;
create function public.visible(flag text) returns text[] language plpgsql stable security definer set search_path=public as $$
declare alt text;
ids text[];
tmp text[];
begin
  alt:=optional_identity();
  if flag is null then return null; elsif alt is not null then return array[alt]; end if;
  select array_agg(team::text) into ids from membership where member=auth.uid()::text and enabled=true;
  SELECT ARRAY['team-a','team-b','foreign']::text[] into tmp;
  if tmp is not null and ids is not null then select array_agg(x) into tmp from unnest(tmp) x where x=any(ids); else tmp:='{}'; end if;
  if tmp is not null and '*'::text=any(tmp) then select array_agg(team_id::text) into tmp from teams where team_id::text=any(ids); end if;
  return tmp;
end $$;
create policy team_access on public.teams for select to anon,authenticated using (team_id = ANY ((SELECT public.visible('read'))::text[]));`);
          const check = Effect.fnUntraced(function* (code: number, ...args: string[]) {
            const run = yield* runSupabaseEffect(
              ["db", "rls", "check", "--output-format", "json", ...args],
              { cwd },
            );
            expect(run.exitCode, run.stderr + run.stdout).toBe(code);
            return yield* decode(run.stdout);
          });
          const focus = [
            "--role",
            "authenticated",
            "--operation",
            "select",
            "--table",
            "public.teams",
          ];
          expect(yield* check(2, ...focus)).toMatchObject({
            coverage: { unknown: 1 },
            results: [
              {
                status: "unknown",
                evidence: expect.arrayContaining([
                  expect.objectContaining({ condition: "unverified_array_origin" }),
                ]),
              },
            ],
          });
          const intent = path.join(cwd, "supabase", "rls-check.toml");
          yield* fs.writeFileString(
            intent,
            `[[identity]]\nrole="authenticated"\nfunction="public.optional_identity()"\nassume="null"\n`,
          );
          expect(yield* check(2, ...focus, "--role", "anon")).toMatchObject({
            results: expect.arrayContaining([
              expect.objectContaining({
                key: expect.objectContaining({ role: "authenticated" }),
                status: "pass",
                code: "related_caller_bound",
                evidence: expect.arrayContaining([
                  expect.objectContaining({
                    condition: "array_membership",
                    key: "team",
                    column: "team_id",
                    subject: "member",
                    identity_assumptions: ["public.optional_identity()"],
                  }),
                ]),
              }),
              expect.objectContaining({
                key: expect.objectContaining({ role: "anon" }),
                status: "unknown",
              }),
            ]),
          });
          const conn = yield* connectReference(Number(addr.split(":")[1]));
          yield* conn(
            "set role authenticated; set request.jwt.claim.sub='00000000-0000-0000-0000-000000000001'",
          );
          expect((yield* conn("select team_id from teams order by team_id")).rows).toEqual([
            { team_id: "team-a" },
          ]);
          yield* conn("set request.jwt.claim.alt='foreign'");
          expect((yield* conn("select team_id from teams order by team_id")).rows).toEqual([
            { team_id: "foreign" },
          ]);
          yield* conn("reset role");
          yield* fs.remove(intent);
          yield* sql(`create or replace function public.visible(flag text) returns text[] language plpgsql stable security definer set search_path=public as $$
declare ids text[];
begin
  select array_agg(team) into ids from membership where member=auth.uid()::text;
  if flag is null then return '{}'; end if;
  return ids;
end $$;`);
          expect(yield* check(0, ...focus, "--role", "anon")).toMatchObject({
            coverage: { passed: 1, policy_closed: 1, unknown: 0 },
            results: expect.arrayContaining([
              expect.objectContaining({
                key: expect.objectContaining({ role: "anon" }),
                status: "denied",
                code: "policy_closed",
              }),
            ]),
          });
          yield* sql(
            `alter policy team_access on teams using(team_id = all(public.visible('read')))`,
          );
          expect(yield* check(2, ...focus)).toMatchObject({ results: [{ status: "unknown" }] });
          yield* fs.writeFileString(
            intent,
            `[[identity]]\nrole="authenticated"\nfunction="public.missing()"\nassume="null"\n`,
          );
          expect(yield* check(3, ...focus)).toMatchObject({
            errors: [{ code: "invalid_identity_contract" }],
          });
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );

  it.live(
    "distinguishes an array intersection from a filter on the wrong key or a shadowed local",
    () =>
      Effect.scoped(
        Effect.gen(function* () {
          const { cwd, sql, addr } = yield* project(host);
          yield* sql(`create role authenticated;
create schema auth;
create function auth.uid() returns uuid language sql stable as $$
  select nullif(current_setting('request.jwt.claim.sub', true), '')::uuid
$$;
create table members(team uuid, member uuid);
insert into members values ('00000000-0000-0000-0000-000000000011','00000000-0000-0000-0000-000000000001');
create table teams(id uuid, permitted text[]);
insert into teams select team,array[team::text] from members;
insert into teams values ('00000000-0000-0000-0000-000000000001',array['00000000-0000-0000-0000-000000000001']);`);
          const fixtures = [
            [
              "matched",
              "select array_agg(id::text) into result from teams where id::text=any(ids)",
            ],
            [
              "wrong_key",
              "select array_agg(member::text) into result from members where team::text=any(ids)",
            ],
            [
              "shadowed",
              "select array_agg(id::text) into result from teams where id::text=any(permitted)",
            ],
          ];
          for (const [table, query] of fixtures) {
            yield* sql(`create table ${table} as select id::text from teams;
grant select on ${table} to authenticated;
alter table ${table} enable row level security;
create function ${table}_ids() returns text[] language plpgsql stable security definer set search_path=public as $$
declare ids text[]; permitted text[]; result text[];
begin
  select array_agg(team::text) into ids from members where member=auth.uid();
  permitted := ids;
  ${query};
  return result;
end $$;
create policy team_access on ${table} for select using(id=any(${table}_ids()));`);
          }
          const reader = yield* connectReference(Number(addr.split(":")[1]));
          yield* reader(
            "set plpgsql.variable_conflict=use_column; set role authenticated; set request.jwt.claim.sub='00000000-0000-0000-0000-000000000001'",
          );
          expect((yield* reader("select id from matched")).rows).toEqual([
            { id: "00000000-0000-0000-0000-000000000011" },
          ]);
          expect((yield* reader("select id from wrong_key")).rows).toEqual([
            { id: "00000000-0000-0000-0000-000000000001" },
          ]);
          expect((yield* reader("select id from shadowed")).rows).toHaveLength(2);
          const run = yield* runSupabaseEffect(
            [
              "db",
              "rls",
              "check",
              "--output-format",
              "json",
              "--role",
              "authenticated",
              "--operation",
              "select",
              ...fixtures.flatMap(([table]) => ["--table", `public.${table}`]),
            ],
            { cwd },
          );
          expect(run.exitCode, run.stderr + run.stdout).toBe(2);
          expect(yield* decode(run.stdout)).toMatchObject({
            coverage: { passed: 1, unknown: 2 },
            results: expect.arrayContaining([
              expect.objectContaining({
                key: expect.objectContaining({ table: "matched" }),
                status: "pass",
                code: "related_caller_bound",
              }),
              ...["wrong_key", "shadowed"].map((table) =>
                expect.objectContaining({
                  key: expect.objectContaining({ table }),
                  status: "unknown",
                }),
              ),
            ]),
          });
        }).pipe(Effect.provide(BunServices.layer)),
      ),
    { timeout: 120_000 },
  );
});
