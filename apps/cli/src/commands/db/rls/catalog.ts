import { subjectHelperSql } from "./supabase.ts";
import { Effect, Schema } from "effect";
import type { DbSession } from "../../../command-internal/db-connection.service.ts";

export const operations = ["select", "insert", "update", "delete"] as const;
export type Operation = (typeof operations)[number];
const rights = Schema.Struct({
  select: Schema.Boolean,
  insert: Schema.Boolean,
  update: Schema.Boolean,
});
const Column = Schema.Struct({
  name: Schema.String,
  num: Schema.Finite,
  type: Schema.Finite,
  required: Schema.Boolean,
  ...rights.fields,
});
export type Column = typeof Column.Type;
const Policy = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  permissive: Schema.Boolean,
  helpers: Schema.Array(Schema.Struct({ name: Schema.String, definer: Schema.Boolean })),
  using: Schema.NullOr(Schema.String),
  check: Schema.NullOr(Schema.String),
});
export type Policy = typeof Policy.Type;
const Table = Schema.Struct({
  schema: Schema.String,
  table: Schema.String,
  role: Schema.String,
  kind: Schema.String,
  usage: Schema.Boolean,
  enabled: Schema.Boolean,
  owner: Schema.Boolean,
  forced: Schema.Boolean,
  bypass: Schema.Boolean,
  ...rights.fields,
  delete: Schema.Boolean,
  complex: Schema.Boolean,
  rewrite: Schema.Boolean,
  canCallUid: Schema.Boolean,
  columns: Schema.Array(Column),
  policies: Schema.Array(Policy),
});
export type Table = typeof Table.Type;
const Route = Schema.Struct({
  schema: Schema.String,
  role: Schema.String,
  kind: Schema.String,
  name: Schema.String,
});
const Inventory = Schema.Struct({
  version: Schema.Finite,
  database: Schema.String,
  roles: Schema.Array(Schema.String),
  privileged: Schema.Array(Schema.String),
  schemas: Schema.Array(Schema.String),
  uid: Schema.NullOr(Schema.Finite),
  tables: Schema.Array(Table),
  routes: Schema.Array(Route),
});
export type Inventory = typeof Inventory.Type;

// Only bound policy trees cross the wire. Deparsing arbitrary constants can run type output functions.
const sql = (supabase: boolean) => `
WITH identity_helper AS MATERIALIZED (${supabase ? subjectHelperSql : "SELECT NULL::bigint AS oid,NULL::oid AS namespace WHERE false"}),
roles AS MATERIALIZED (
  SELECT oid,rolname,rolsuper OR rolbypassrls AS privileged FROM pg_roles
  WHERE oid>=16384 OR oid=10 OR rolname::text=ANY($1::text[]) OR rolname::text=ANY($3::text[])
), clients AS MATERIALIZED (
  SELECT * FROM roles WHERE CASE WHEN cardinality($1::text[])>0
    THEN rolname::text=ANY($1::text[]) ELSE NOT privileged OR rolname::text=ANY($3::text[]) END
), namespaces AS MATERIALIZED (
  SELECT oid,nspname FROM pg_namespace
  WHERE oid NOT IN (11,99) AND nspname NOT IN ('information_schema','pg_toast')
    AND NOT pg_is_other_temp_schema(oid) AND oid<>pg_my_temp_schema()
    AND (cardinality($2::text[])=0 OR nspname::text=ANY($2::text[]))
), relations AS MATERIALIZED (
  SELECT c.*,n.nspname FROM pg_class c JOIN namespaces n ON n.oid=c.relnamespace
  WHERE relkind IN ('r','p','f','v','m') AND relpersistence <> 't'
), checks AS (
  SELECT c.nspname AS schema,c.relname AS "table",r.rolname AS role,c.relkind AS kind,
    has_schema_privilege(r.oid,c.relnamespace,'USAGE') AS usage,
    c.relrowsecurity AS enabled,c.relforcerowsecurity AS forced,
    pg_has_role(r.oid,c.relowner,'USAGE') AS owner,r.privileged AS bypass,
    has_table_privilege(r.oid,c.oid,'SELECT') AS "select",
    has_table_privilege(r.oid,c.oid,'INSERT') AS "insert",
    has_table_privilege(r.oid,c.oid,'UPDATE') AS "update",
    has_table_privilege(r.oid,c.oid,'DELETE') AS "delete",
    EXISTS (SELECT FROM identity_helper h WHERE has_function_privilege(r.oid,h.oid::oid,'EXECUTE')
      AND has_schema_privilege(r.oid,h.namespace,'USAGE')) AS "canCallUid",
    c.relhasrules AS rewrite,
    c.relhasrules OR c.relhastriggers OR c.relhassubclass OR c.relispartition OR
      EXISTS (SELECT FROM pg_constraint k WHERE k.conrelid=c.oid OR k.confrelid=c.oid) OR
      EXISTS (SELECT FROM pg_index i WHERE i.indrelid=c.oid) OR
      EXISTS (SELECT FROM pg_attrdef d WHERE d.adrelid=c.oid) AS complex,
    COALESCE((SELECT json_agg(json_build_object(
        'name',a.attname,'num',a.attnum,'type',a.atttypid::int8,'required',a.attnotnull,
        'select',has_column_privilege(r.oid,c.oid,a.attnum,'SELECT'),
        'insert',has_column_privilege(r.oid,c.oid,a.attnum,'INSERT'),
        'update',has_column_privilege(r.oid,c.oid,a.attnum,'UPDATE')) ORDER BY a.attnum)
      FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),'[]') AS columns,
    COALESCE((SELECT json_agg(json_build_object(
        'name',p.polname,'command',p.polcmd,'permissive',p.polpermissive,
        'using',p.polqual::text,'check',p.polwithcheck::text,
        'helpers',ARRAY(SELECT json_build_object('name', format('%I.%I(%s)',n.nspname,f.proname,oidvectortypes(f.proargtypes)), 'definer',f.prosecdef)
          FROM pg_depend d JOIN pg_proc f ON f.oid=d.refobjid JOIN pg_namespace n ON n.oid=f.pronamespace
          WHERE d.classid='pg_policy'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass
          ORDER BY n.nspname,f.proname,f.oid)) ORDER BY p.polname)
      FROM pg_policy p WHERE p.polrelid=c.oid AND
        (0=ANY(p.polroles) OR EXISTS(SELECT FROM unnest(p.polroles) g WHERE g<>0 AND pg_has_role(r.oid,g,'USAGE')))),'[]') AS policies
  FROM relations c CROSS JOIN clients r WHERE c.relkind IN ('r','p','f')
), routes AS (
  SELECT c.nspname AS schema,r.rolname AS role, CASE WHEN c.relkind='m' THEN 'materialized_view'
      WHEN EXISTS (SELECT FROM pg_options_to_table(c.reloptions)
        WHERE option_name='security_invoker' AND option_value::boolean) THEN 'invoker_view' ELSE 'owner_view' END AS kind,
    format('%I.%I',c.nspname,c.relname) AS name
  FROM relations c CROSS JOIN clients r WHERE c.relkind IN ('v','m') AND has_schema_privilege(r.oid,c.relnamespace,'USAGE') AND
    (has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE') OR has_table_privilege(r.oid,c.oid,'DELETE'))
  UNION ALL
  SELECT n.nspname,r.rolname,CASE WHEN p.prosecdef THEN 'security_definer' ELSE 'function' END,format('%I.%I(%s)',n.nspname,p.proname,oidvectortypes(p.proargtypes))
  FROM pg_proc p JOIN namespaces n ON p.pronamespace=n.oid CROSS JOIN clients r
  WHERE p.prokind IN ('f','p') AND has_schema_privilege(r.oid,n.oid,'USAGE') AND has_function_privilege(r.oid,p.oid,'EXECUTE')
)
SELECT json_build_object(
 'version',current_setting('server_version_num')::int,'database',current_database(),
 'roles',ARRAY(SELECT rolname FROM clients ORDER BY rolname),
 'privileged',ARRAY(SELECT rolname FROM roles WHERE privileged AND NOT EXISTS (SELECT FROM clients WHERE clients.oid=roles.oid) ORDER BY rolname),
 'schemas',ARRAY(SELECT nspname FROM namespaces ORDER BY nspname),
 'uid',(SELECT oid FROM identity_helper),
 'tables',ARRAY(SELECT row_to_json(t) FROM checks t ORDER BY t.schema,t."table",t.role),
 'routes',ARRAY(SELECT row_to_json(a) FROM routes a ORDER BY a.role,a.kind,a.name)
)::text AS inventory`;

export const inspectCatalog = Effect.fn("DbRls.inspectCatalog")(function* (
  session: DbSession,
  roles: readonly string[],
  schemas: readonly string[],
  intentRoles: readonly string[],
  supabase: boolean,
) {
  yield* session.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  yield* session.exec("SET LOCAL search_path = pg_catalog");
  yield* session.exec("SET LOCAL statement_timeout = '15s'");
  yield* session.exec("SET LOCAL lock_timeout = '2s'");
  const rows = yield* session
    .query(sql(supabase), [roles, schemas, intentRoles])
    .pipe(Effect.ensuring(session.exec("ROLLBACK").pipe(Effect.ignore)));
  return yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Inventory))(
    rows[0]?.["inventory"],
  );
});
