// Match only reviewed SQL bodies. The name alone cannot establish the helper's meaning.
export const subjectHelperSql = `SELECT p.oid::int8 AS oid,n.oid AS namespace FROM pg_proc p JOIN pg_namespace n ON n.oid=p.pronamespace
   JOIN pg_language l ON l.oid=p.prolang WHERE n.nspname='auth' AND p.proname='uid'
   AND p.pronargs=0 AND p.prorettype=2950 AND l.lanname='sql' AND p.provolatile='s'
   AND NOT p.prosecdef AND NOT p.proretset AND p.proconfig IS NULL AND p.prosqlbody IS NULL
   AND regexp_replace(trim(trailing ';' from trim(regexp_replace(p.prosrc,'[[:space:]]+',' ','g'))), '^SELECT ', 'select ') IN (
   'select nullif(current_setting(''request.jwt.claim.sub'', true), '''')::uuid',
   'select nullif(current_setting(''request.jwt.claim.sub'',true),'''')::uuid',
   'select coalesce( nullif(current_setting(''request.jwt.claim.sub'', true), ''''), (nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb ->> ''sub'') )::uuid',
   'select coalesce( nullif(current_setting(''request.jwt.claim.sub'', true), ''''), nullif(current_setting(''request.jwt.claims'', true), '''')::jsonb ->> ''sub'' )::uuid'
   )`;

export const gatewayRoles = ["anon", "authenticated"];
export const gatewayAssumptions = [
  "gateway_binds_subject",
  "anon_has_no_subject",
  "trusted_auth_search_path",
  "no_temporary_shadowing_of_auth_lookups",
  "pg_catalog_first_for_helper_operators",
  "no_temporary_shadowing_of_definer_lookups",
  "fixed_request_subject",
  "standard_conforming_strings_on",
];

type Parser = typeof import("@libpg-query/parser");
type Return = NonNullable<ReturnType<typeof import("./plpgsql.ts").parseReturn>>;

// The profile assumes trusted resolution of built-ins and consistent gateway subject settings.
export function readsSubject(parser: Parser, body: Return) {
  const local = body.locals[0];
  if (
    body.locals.length !== 1 ||
    !local?.default_val ||
    local.datatype.PLpgSQL_type.typname.trim() !== "text" ||
    !/^[a-z_][a-z0-9_]*$/.test(local.refname) ||
    local.refname === "found"
  )
    return false;
  const syntax = (query: string) => {
    const { stmts } = parser.parseSync(`select ${query}`);
    return stmts?.length === 1
      ? JSON.stringify(stmts[0]?.stmt, (key, v) => (key === "location" ? undefined : v))
      : undefined;
  };
  return (
    syntax(local.default_val.PLpgSQL_expr.query) ===
      syntax(
        `coalesce(nullif(current_setting('request.jwt.claim.sub',true),''),(nullif(current_setting('request.jwt.claims',true),'')::jsonb ->> 'sub'))`,
      ) && syntax(body.query) === syntax(`nullif("${local.refname}",'')::uuid`)
  );
}
