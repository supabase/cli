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
];
