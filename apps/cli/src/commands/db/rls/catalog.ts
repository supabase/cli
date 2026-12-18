import type { HelperPlan } from "./binding.ts";
import { prepareHelpers } from "./helpers.ts";
import { subjectHelperSql } from "./supabase.ts";
import { openPostgres } from "./postgres.ts";
import { rewritePolicies } from "./rewrite.ts";
import { Effect, Schema } from "effect";
import type { DbExecError } from "../../../command-internal/db-connection.errors.ts";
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
const HelperSchema = Schema.Struct({
  name: Schema.String,
  definer: Schema.Boolean,
  oid: Schema.Finite,
  body: Schema.NullOr(Schema.String),
  language: Schema.String,
  returns: Schema.Finite,
  strict: Schema.Boolean,
  stable: Schema.Boolean,
  fixed: Schema.Boolean,
  arguments: Schema.Array(Schema.Finite),
  enumArguments: Schema.Array(Schema.Finite),
  defaults: Schema.Finite,
  variadic: Schema.Boolean,
  names: Schema.Array(Schema.String),
  source: Schema.NullOr(Schema.String),
  defaultTree: Schema.optional(Schema.NullOr(Schema.String)),
  defaultSubjects: Schema.optional(
    Schema.Array(Schema.Struct({ oid: Schema.Finite, source: Schema.String })),
  ),
  lookupSource: Schema.optional(Schema.NullOr(Schema.String)),
  definerSource: Schema.optional(Schema.NullOr(Schema.String)),
  arraySource: Schema.optional(Schema.NullOr(Schema.String)),
  definerPublicPath: Schema.optional(Schema.Boolean),
  reason: Schema.NullOr(Schema.String),
});
const Policy = Schema.Struct({
  name: Schema.String,
  command: Schema.String,
  permissive: Schema.Boolean,
  helpers: Schema.Array(HelperSchema),
  using: Schema.NullOr(Schema.String),
  check: Schema.NullOr(Schema.String),
});
export type Policy = typeof Policy.Type;
export type Helper = Policy["helpers"][number];
export type Projection = { schema: string; relation: string; attribute: string };
export type LookupRelation = (typeof Bindings.Type)["relations"][number];

export type HelperLookup = (
  requests: readonly { role: string; schema: string; routine: string }[],
  columns: readonly Projection[],
  relations?: readonly { schema: string; relation: string }[],
) => Effect.Effect<typeof Bindings.Type, DbExecError | Schema.SchemaError>;
const Table = Schema.Struct({
  oid: Schema.Finite,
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
  mutates: Schema.Boolean,
  rewrite: Schema.Boolean,
  canCallUid: Schema.Boolean,
  truncate: Schema.Boolean,
  references: Schema.Boolean,
  grants: Schema.Array(
    Schema.Struct({
      operation: Schema.String,
      source: Schema.String,
      grantee: Schema.String,
      column: Schema.NullOr(Schema.String),
    }),
  ),
  columns: Schema.Array(Column),
  policies: Schema.Array(Policy),
});
export type Table = typeof Table.Type & {
  readonly program?: import("./rewrite.ts").PolicyProgram;
  readonly helpers?: ReadonlyMap<number, HelperPlan>;
  readonly subjects?: ReadonlySet<number>;
  readonly definerProofs?: ReadonlyMap<number, import("./definer.ts").DefinerProof>;
  readonly arrayProofs?: ReadonlyMap<number, import("./array-proofs.ts").ArrayProof>;
  readonly links?: import("./link-inputs.ts").LinkInputs;
};
const Route = Schema.Struct({
  owner: Schema.String,
  writable: Schema.Boolean,
  readable: Schema.Boolean,
  statement: Schema.NullOr(Schema.String),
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
  invalidIdentity: Schema.optional(Schema.Boolean),
  tables: Schema.Array(Table),
  routes: Schema.Array(Route),
  memberships: Schema.Array(
    Schema.Struct({
      role: Schema.String,
      member_of: Schema.String,
      inherited: Schema.Boolean,
      can_set: Schema.NullOr(Schema.Boolean),
    }),
  ),
  defaults: Schema.Array(
    Schema.Struct({
      creator: Schema.String,
      schema: Schema.NullOr(Schema.String),
      role: Schema.String,
      operation: Schema.String,
      object: Schema.String,
    }),
  ),
});
export type Inventory = Omit<typeof Inventory.Type, "tables"> & {
  readonly tables: readonly Table[];
};

const helperProjection = (
  supabase = false,
) => `json_build_object('name', format('%I.%I(%s)',n.nspname,f.proname,oidvectortypes(f.proargtypes)), 'definer',f.prosecdef,'oid',f.oid::bigint,
          'language',l.lanname,'defaults',f.pronargdefaults,'variadic',f.provariadic<>0,'returns',f.prorettype::bigint,'strict',f.proisstrict,'stable',f.provolatile='s','fixed',coalesce(f.proconfig=ARRAY['search_path=pg_catalog'],false),
          'arguments',ARRAY(SELECT arg::bigint FROM unnest(f.proargtypes) arg),
          'enumArguments',ARRAY(SELECT arg.type_oid::bigint
            FROM unnest(f.proargtypes) WITH ORDINALITY arg(type_oid,ordinality)
            JOIN pg_type typ ON typ.oid=arg.type_oid AND typ.typtype='e'),
          'names',coalesce(f.proargnames,ARRAY[]::text[]),
          'reason',eligibility.reason,
          'body',CASE WHEN eligibility.reason IS NULL AND f.pronargs=1 AND f.proargtypes[0]=16 AND l.lanname='sql' THEN f.prosqlbody::text END,
          'source',CASE WHEN eligibility.reason IS NULL AND f.prosqlbody IS NULL THEN f.prosrc END${
            supabase
              ? `,
          'defaultTree',CASE WHEN eligibility.reason IS NULL AND f.pronargdefaults>0 AND octet_length(f.proargdefaults::text)<=65536 THEN f.proargdefaults::text END,
          'lookupSource',CASE WHEN f.prokind='f' AND NOT f.prosecdef AND f.provariadic=0
            AND l.lanname='sql' AND f.prosqlbody IS NULL AND (f.proconfig IS NULL OR f.proconfig=ARRAY['search_path=pg_catalog'])
            AND has_schema_privilege(r.oid,n.oid,'USAGE') AND has_function_privilege(r.oid,f.oid,'EXECUTE')
            AND NOT f.proretset AND f.proargmodes IS NULL AND octet_length(f.prosrc)<=16384
            AND f.prorettype=20 AND ((f.pronargs=1 AND f.proargtypes[0]=20 AND f.provolatile IN ('s','v')) OR (f.pronargs=0 AND f.provolatile='s')) THEN f.prosrc END,
          'definerSource',CASE WHEN f.prosecdef AND f.prokind='f' AND l.lanname='sql' AND f.provolatile='s'
            AND f.prorettype=16 AND f.pronargs BETWEEN 1 AND 16 AND f.provariadic=0 AND NOT f.proretset
            AND f.proargmodes IS NULL AND octet_length(f.prosrc)<=16384 AND f.prosqlbody IS NULL
            AND (f.proconfig IS NULL OR f.proconfig=ARRAY['search_path=public'] OR f.proconfig=ARRAY['search_path=pg_catalog'] OR f.proconfig=ARRAY['search_path=""'])
            AND has_function_privilege(r.oid,f.oid,'EXECUTE')
            AND EXISTS (SELECT FROM identity_helper ih JOIN pg_proc id ON id.oid=ih.oid::oid
              WHERE has_schema_privilege(f.proowner,ih.namespace,'USAGE') AND has_function_privilege(f.proowner,id.oid,'EXECUTE')
                AND NOT EXISTS (SELECT FROM pg_proc other WHERE other.pronamespace=id.pronamespace AND other.proname=id.proname AND other.oid<>id.oid))
            AND current_setting('standard_conforming_strings')='on'
            THEN f.prosrc END,
          'arraySource',CASE WHEN f.prosecdef AND f.prokind='f' AND l.lanname='plpgsql' AND f.provolatile='s'
            AND f.prorettype=1009 AND f.pronargs BETWEEN 0 AND 16 AND f.provariadic=0 AND NOT f.proretset
            AND NOT EXISTS (SELECT FROM unnest(f.proargtypes) arg WHERE arg<>25)
            AND f.proargmodes IS NULL AND f.pronargdefaults=0 AND octet_length(f.prosrc)<=16384 AND f.prosqlbody IS NULL
            AND f.proconfig=ARRAY['search_path=public'] AND has_function_privilege(r.oid,f.oid,'EXECUTE')
            AND current_setting('standard_conforming_strings')='on'
            AND EXISTS (SELECT FROM identity_helper ih JOIN pg_proc id ON id.oid=ih.oid::oid
              WHERE has_schema_privilege(f.proowner,ih.namespace,'USAGE') AND has_function_privilege(f.proowner,id.oid,'EXECUTE')
                AND NOT EXISTS (SELECT FROM pg_proc other WHERE other.pronamespace=id.pronamespace AND other.proname=id.proname AND other.oid<>id.oid))
            AND NOT EXISTS (SELECT FROM pg_proc shadow JOIN pg_namespace sn ON sn.oid=shadow.pronamespace WHERE sn.nspname='public' AND shadow.proname IN ('array_agg','unnest'))
            AND NOT EXISTS (SELECT FROM pg_type shadow JOIN pg_namespace sn ON sn.oid=shadow.typnamespace WHERE sn.nspname='public' AND shadow.typname IN ('text','jsonb'))
            THEN f.prosrc END,
          'definerPublicPath',coalesce(f.prosecdef AND f.proconfig=ARRAY['search_path=public'],false),
          'defaultSubjects',CASE WHEN eligibility.reason IS NULL AND f.pronargdefaults>0 THEN ARRAY(SELECT json_build_object('oid',df.oid::bigint,'source',df.prosrc)
            FROM pg_depend dd JOIN pg_proc df ON df.oid=dd.refobjid JOIN pg_namespace dn ON dn.oid=df.pronamespace JOIN pg_language dl ON dl.oid=df.prolang
            WHERE dd.classid='pg_proc'::regclass AND dd.objid=f.oid AND dd.refclassid='pg_proc'::regclass
              AND df.prokind='f' AND NOT df.prosecdef AND df.prorettype=2950 AND df.pronargs=0 AND df.provolatile='s'
              AND dl.lanname='plpgsql' AND df.proconfig IS NULL AND NOT df.proretset AND df.proargmodes IS NULL
              AND has_schema_privilege(r.oid,dn.oid,'USAGE') AND has_function_privilege(r.oid,df.oid,'EXECUTE')
              AND octet_length(df.prosrc)<=16384 GROUP BY df.oid,df.prosrc) ELSE '{}'::json[] END`
              : ""
          })`;
const helperEligibility = (supabase: boolean, nested: boolean) => `CROSS JOIN LATERAL (SELECT CASE
            WHEN f.prosecdef THEN 'security_definer'
            WHEN f.provolatile='v' THEN 'volatile_helper'
            WHEN l.lanname NOT IN ('sql','plpgsql') THEN 'helper_language'
            WHEN f.proconfig IS NOT NULL AND f.proconfig<>ARRAY['search_path=pg_catalog'] THEN 'helper_settings'
            WHEN ${nested ? "NOT has_schema_privilege(r.oid,n.oid,'USAGE') OR " : ""}NOT has_function_privilege(r.oid,f.oid,'EXECUTE') THEN 'helper_permission'
            WHEN f.prokind<>'f' OR f.proretset OR (f.prorettype<>16 AND NOT (${supabase ? "l.lanname='plpgsql' AND f.prorettype=2950 AND f.pronargs=0 AND f.provolatile='s' AND f.proconfig IS NULL AND has_schema_privilege(r.oid,n.oid,'USAGE')" : "false"})) OR f.proargmodes IS NOT NULL OR f.pronargs>16 THEN 'helper_signature'
            WHEN octet_length(f.prosrc)>16384 THEN 'helper_limit'
          END AS reason) eligibility`;

const helperLookupSql = `
SELECT json_build_object('candidates',ARRAY(
SELECT json_build_object('role',q.role,'schema',q.schema,'routine',q.routine,
  'helper',${helperProjection(false)})
FROM json_to_recordset($1::json) AS q(role text,schema text,routine text)
JOIN pg_roles r ON r.rolname=q.role
JOIN pg_namespace n ON n.nspname=q.schema
JOIN pg_proc f ON f.pronamespace=n.oid AND f.proname=q.routine
JOIN pg_language l ON l.oid=f.prolang
${helperEligibility(false, true)}
LIMIT 257),
'columns', ARRAY(
SELECT json_build_object('schema',q.schema,'relation',q.relation,'attribute',q.attribute,'type',a.atttypid::bigint)
FROM json_to_recordset($2::json) AS q(schema text,relation text,attribute text)
JOIN pg_namespace n ON n.nspname=q.schema
JOIN pg_class c ON c.relnamespace=n.oid AND c.relname=q.relation AND c.relkind='r'
JOIN pg_attribute a ON a.attrelid=c.oid AND a.attname=q.attribute AND a.attnum>0 AND NOT a.attisdropped
),
'relations',ARRAY(
SELECT json_build_object('schema',n.nspname,'requestedSchema',q.schema,'relation',c.relname,'ordinary',c.relkind='r','publicUnshadowed',NOT EXISTS (SELECT FROM pg_class shadow JOIN pg_namespace sn ON sn.oid=shadow.relnamespace WHERE shadow.relname=c.relname AND sn.nspname='pg_catalog'),'columns',coalesce((SELECT json_agg(json_build_object('name',a.attname,'type',a.atttypid::bigint,'deterministic',a.attcollation=0 OR EXISTS (SELECT FROM pg_collation k WHERE k.oid=a.attcollation AND k.collisdeterministic)) ORDER BY a.attnum)
  FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped),'[]'))
FROM json_to_recordset($3::json) AS q(schema text,relation text)
JOIN pg_class c ON c.relname=q.relation AND c.relkind IN ('r','v') AND c.relpersistence<>'t'
JOIN pg_namespace n ON n.oid=c.relnamespace
WHERE n.nspname=q.schema OR (q.schema='' AND NOT EXISTS (SELECT FROM pg_class other WHERE other.relname=c.relname AND other.oid<>c.oid))
))::text AS bindings`;

const Bindings = Schema.fromJsonString(
  Schema.Struct({
    candidates: Schema.Array(
      Schema.Struct({
        role: Schema.String,
        schema: Schema.String,
        routine: Schema.String,
        helper: HelperSchema,
      }),
    ),
    columns: Schema.Array(
      Schema.Struct({
        schema: Schema.String,
        relation: Schema.String,
        attribute: Schema.String,
        type: Schema.Finite,
      }),
    ),
    relations: Schema.Array(
      Schema.Struct({
        schema: Schema.String,
        relation: Schema.String,
        requestedSchema: Schema.String,
        ordinary: Schema.optional(Schema.Boolean),
        publicUnshadowed: Schema.optional(Schema.Boolean),
        columns: Schema.Array(
          Schema.Struct({
            name: Schema.String,
            type: Schema.Finite,
            deterministic: Schema.Boolean,
          }),
        ),
      }),
    ),
  }),
);

// Deparsing constants can invoke type output functions. Read bound trees and only the eligible helper sources.
const sql = (supabase: boolean, surface: boolean) => `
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
  SELECT c.oid::bigint AS oid,c.nspname AS schema,c.relname AS "table",r.rolname AS role,c.relkind AS kind,
    has_schema_privilege(r.oid,c.relnamespace,'USAGE') AS usage,
    c.relrowsecurity AS enabled,c.relforcerowsecurity AS forced,
    pg_has_role(r.oid,c.relowner,'USAGE') AS owner,r.privileged AS bypass,
    has_table_privilege(r.oid,c.oid,'SELECT') AS "select",
    has_table_privilege(r.oid,c.oid,'INSERT') AS "insert",
    has_table_privilege(r.oid,c.oid,'UPDATE') AS "update",
    has_table_privilege(r.oid,c.oid,'DELETE') AS "delete",
    EXISTS (SELECT FROM identity_helper h WHERE has_function_privilege(r.oid,h.oid::oid,'EXECUTE')
      AND has_schema_privilege(r.oid,h.namespace,'USAGE')) AS "canCallUid",
    has_table_privilege(r.oid,c.oid,'TRUNCATE') AS truncate,
    has_any_column_privilege(r.oid,c.oid,'REFERENCES') AS "references",
    ARRAY(SELECT json_build_object('operation',lower(g.privilege_type),'grantee',coalesce(grantee.rolname::text,'PUBLIC'),
      'source',CASE WHEN g.grantee=0 THEN 'public' WHEN g.grantee=r.oid THEN 'direct' ELSE 'inherited' END,
      'column',acl.col)
      FROM (SELECT coalesce(c.relacl,acldefault('r',c.relowner)) rights,NULL::name col
        UNION ALL SELECT attacl,attname FROM pg_attribute WHERE attrelid=c.oid AND attnum>0 AND NOT attisdropped AND attacl IS NOT NULL) acl
      CROSS JOIN LATERAL aclexplode(acl.rights) g LEFT JOIN pg_roles grantee ON grantee.oid=g.grantee
      WHERE CASE WHEN g.grantee=0 THEN true ELSE pg_has_role(r.oid,g.grantee,'USAGE') END
      ORDER BY g.privilege_type,grantee.rolname,acl.col) AS grants,
    c.relhasrules AS rewrite,
    c.relhastriggers OR c.relhassubclass OR c.relispartition OR
      EXISTS (SELECT FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated<>'') AS mutates,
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
        'helpers',ARRAY(SELECT ${helperProjection(supabase)}
          FROM pg_depend d JOIN pg_proc f ON f.oid=d.refobjid JOIN pg_namespace n ON n.oid=f.pronamespace
          JOIN pg_language l ON l.oid=f.prolang
          ${helperEligibility(supabase, false)}
          WHERE d.classid='pg_policy'::regclass AND d.objid=p.oid AND d.refclassid='pg_proc'::regclass
          ORDER BY n.nspname,f.proname,f.oid)) ORDER BY p.polname)
      FROM pg_policy p WHERE p.polrelid=c.oid AND
        (0=ANY(p.polroles) OR EXISTS(SELECT FROM unnest(p.polroles) g WHERE g<>0 AND pg_has_role(r.oid,g,'USAGE')))),'[]') AS policies
  FROM relations c CROSS JOIN clients r WHERE c.relkind IN ('r','p','f')
), routes AS (
  SELECT c.nspname AS schema,r.rolname AS role, CASE WHEN c.relkind='m' THEN 'materialized_view'
      WHEN EXISTS (SELECT FROM pg_options_to_table(c.reloptions)
        WHERE option_name='security_invoker' AND option_value::boolean) THEN 'invoker_view' ELSE 'owner_view' END AS kind,
    format('%I.%I',c.nspname,c.relname) AS name,pg_get_userbyid(c.relowner) AS owner,
    has_any_column_privilege(r.oid,c.oid,'SELECT') AS readable,
    has_any_column_privilege(r.oid,c.oid,'INSERT,UPDATE') OR has_table_privilege(r.oid,c.oid,'DELETE') AS writable,
    ${surface ? `(SELECT w.ev_action::text FROM pg_rewrite w WHERE w.ev_class=c.oid AND w.rulename='_RETURN' AND c.relkind='v')` : "NULL::text"} AS statement
  FROM relations c CROSS JOIN clients r WHERE c.relkind IN ('v','m') AND has_schema_privilege(r.oid,c.relnamespace,'USAGE') AND
    (has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE') OR has_table_privilege(r.oid,c.oid,'DELETE'))
  UNION ALL
  SELECT n.nspname,r.rolname,CASE WHEN p.prosecdef THEN 'security_definer' ELSE 'function' END,format('%I.%I(%s)',n.nspname,p.proname,oidvectortypes(p.proargtypes)),pg_get_userbyid(p.proowner), true,false,
    ${
      surface
        ? `CASE WHEN p.prokind='f' AND p.pronargs=0 AND p.provolatile='s' AND p.proconfig IS NULL AND p.proretset
      AND p.prorettype IN (16,19,23,25,2950) AND p.prolang=(SELECT oid FROM pg_language WHERE lanname='sql')
      THEN p.prosqlbody::text END`
        : "NULL::text"
    }
  FROM pg_proc p JOIN namespaces n ON p.pronamespace=n.oid CROSS JOIN clients r
  WHERE p.prokind IN ('f','p') AND has_schema_privilege(r.oid,n.oid,'USAGE') AND has_function_privilege(r.oid,p.oid,'EXECUTE')
)
SELECT json_build_object(
 'version',current_setting('server_version_num')::int,'database',current_database(),
 'roles',ARRAY(SELECT rolname FROM clients ORDER BY rolname),
 'privileged',ARRAY(SELECT rolname FROM roles WHERE privileged AND NOT EXISTS (SELECT FROM clients WHERE clients.oid=roles.oid) ORDER BY rolname),
 'memberships',ARRAY(SELECT json_build_object('role',r.rolname,'member_of',g.rolname,
    'inherited',pg_has_role(r.oid,g.oid,'USAGE'),
    'can_set',CASE WHEN current_setting('server_version_num')::int>=160000 THEN pg_has_role(r.oid,g.oid,'SET') END)
    FROM clients r CROSS JOIN pg_roles g WHERE r.oid<>g.oid AND pg_has_role(r.oid,g.oid,'MEMBER') ORDER BY r.rolname,g.rolname),
 'defaults',ARRAY(SELECT json_build_object('creator',pg_get_userbyid(d.defaclrole),'schema',n.nspname,
    'role',coalesce(g.rolname::text,'PUBLIC'),'operation',a.privilege_type,'object',d.defaclobjtype)
    FROM pg_default_acl d LEFT JOIN namespaces n ON n.oid=d.defaclnamespace
    CROSS JOIN LATERAL aclexplode(d.defaclacl) a LEFT JOIN pg_roles g ON g.oid=a.grantee
    WHERE (d.defaclnamespace=0 OR n.oid IS NOT NULL) AND d.defaclobjtype IN ('r','f')
    ORDER BY d.defaclrole,n.nspname,g.rolname,a.privilege_type,d.defaclobjtype),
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
  surface: boolean,
  identities: readonly import("./intent.ts").IdentityContract[] = [],
) {
  yield* session.exec("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
  return yield* Effect.gen(function* () {
    yield* session.exec("SET LOCAL search_path = pg_catalog");
    yield* session.exec("SET LOCAL statement_timeout = '15s'");
    yield* session.exec("SET LOCAL lock_timeout = '2s'");
    const identityRows = identities.length
      ? yield* session.query(
          `SELECT coalesce(bool_or(NOT valid),false)::text AS invalid FROM (
      SELECT q.role,q.schema,q.routine,
        EXISTS(SELECT FROM pg_roles r WHERE r.rolname=q.role) AND
        (SELECT count(*)=1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace JOIN pg_language l ON l.oid=f.prolang
          WHERE n.nspname=q.schema AND f.proname=q.routine AND f.prokind='f' AND f.pronargs=0 AND f.provariadic=0
            AND NOT f.proretset AND f.prorettype=25 AND l.lanname IN ('sql','plpgsql') AND f.proargmodes IS NULL
            AND NOT EXISTS(SELECT FROM pg_proc x WHERE x.pronamespace=f.pronamespace AND x.proname=f.proname AND x.oid<>f.oid)
            AND NOT EXISTS(SELECT FROM pg_proc x JOIN pg_namespace xn ON xn.oid=x.pronamespace WHERE xn.nspname='pg_catalog' AND x.proname=f.proname)) AS valid
      FROM json_to_recordset($1::json) q(role text,schema text,routine text)) checks`,
          [JSON.stringify(identities)],
        )
      : [];
    const invalidIdentity = identityRows[0]?.["invalid"] === "true";
    const rows = yield* session.query(sql(supabase, surface), [roles, schemas, intentRoles]);
    const inventory = yield* Schema.decodeUnknownEffect(Schema.fromJsonString(Inventory))(
      rows[0]?.["inventory"],
    );
    const load: HelperLookup = Effect.fn("DbRls.loadHelpers")(function* (
      requests,
      columns,
      relations = [],
    ) {
      const rows = yield* session.query(helperLookupSql, [
        JSON.stringify(requests),
        JSON.stringify(columns),
        JSON.stringify(relations),
      ]);
      const result = yield* Schema.decodeUnknownEffect(Bindings)(rows[0]?.["bindings"]);
      yield* Effect.annotateCurrentSpan({
        "rls.lookup_requests": requests.length,
        "rls.lookup_candidates": result.candidates.length,
        "rls.lookup_columns": result.columns.length,
        "rls.lookup_relations": result.relations.length,
      });
      return result;
    });
    const pg =
      inventory.version >= 170000 &&
      inventory.version < 180000 &&
      inventory.tables.some((t) => t.policies.length)
        ? yield* openPostgres()
        : undefined;
    const prepared = yield* prepareHelpers(
      { ...inventory, invalidIdentity },
      load,
      pg,
      invalidIdentity ? [] : identities,
    );
    return yield* rewritePolicies(prepared, pg);
  }).pipe(Effect.ensuring(session.exec("ROLLBACK").pipe(Effect.ignore)));
});
