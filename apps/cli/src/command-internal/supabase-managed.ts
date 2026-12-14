/**
 * Schemas, roles and extensions Supabase manages. Every command that skips managed schemas derives
 * its list from `MANAGED_SCHEMAS`; each view below states why it differs.
 */

const MANAGED = [
  "information_schema",
  "pg_*",
  // Initialised by the supabase/postgres image or a Supabase service
  "_analytics",
  "_realtime",
  "_supavisor",
  "auth",
  "etl",
  "extensions",
  "pgbouncer",
  "realtime",
  "storage",
  "supabase_functions",
  "supabase_migrations",
  // Owned by extensions
  "cron",
  "dbdev",
  "graphql",
  "graphql_public",
  "net",
  "pgmq",
  "pgroonga",
  "pgsodium",
  "pgsodium_masks",
  "pgtle",
  "repack",
  "tiger",
  "tiger_data",
  "timescaledb_*",
  "_timescaledb_*",
  "topology",
  "vault",
] as const;

type ManagedSchema = (typeof MANAGED)[number];

/**
 * TimescaleDB's schemas spelled out, for consumers that match exact names or must not catch a user
 * schema that merely shares the prefix.
 */
const TIMESCALEDB_SCHEMAS: Partial<Record<ManagedSchema, ReadonlyArray<string>>> = {
  "timescaledb_*": ["timescaledb_experimental", "timescaledb_information"],
  "_timescaledb_*": [
    "_timescaledb_cache",
    "_timescaledb_catalog",
    "_timescaledb_config",
    "_timescaledb_debug",
    "_timescaledb_functions",
    "_timescaledb_internal",
  ],
};

const withExactTimescaleSchemas = (schemas: ReadonlyArray<ManagedSchema>): ReadonlyArray<string> =>
  schemas.flatMap((schema) => TIMESCALEDB_SCHEMAS[schema] ?? [schema]);

/** pg_dump `--exclude-schema` syntax: a trailing `*` matches any suffix. */
export const MANAGED_SCHEMAS: ReadonlyArray<string> = MANAGED;

const managedSchemasExcept = (kept: ReadonlyArray<ManagedSchema>): ReadonlyArray<ManagedSchema> =>
  MANAGED.filter((schema) => !kept.includes(schema));

/** Escapes `\` and `_` as `LIKE` literals and turns `*` into `%`. */
export function likeEscapeSchema(schemas: ReadonlyArray<string>): ReadonlyArray<string> {
  return schemas.map((schema) =>
    schema.replace(/[\\_*]/g, (char) => {
      switch (char) {
        case "*":
          return "%";
        case "\\":
          return "\\\\";
        default:
          return "\\_";
      }
    }),
  );
}

/**
 * Renders constant patterns as an inline SQL `text[]`; they never contain a quote. `E''` strings keep
 * the `LIKE` escapes intact even when `standard_conforming_strings` is off.
 */
export const sqlTextArray = (values: ReadonlyArray<string>): string =>
  `array[${values.map((value) => `E'${value.replaceAll("\\", "\\\\")}'`).join(", ")}]`;

export const MANAGED_SCHEMA_PATTERNS = likeEscapeSchema(MANAGED_SCHEMAS);

/** A data dump keeps the managed schemas that hold user rows: users, objects, jobs, queues. */
export const DATA_DUMP_EXCLUDED_SCHEMAS: ReadonlyArray<string> = managedSchemasExcept([
  "auth",
  "cron",
  "net",
  "pgmq",
  "storage",
  "supabase_functions",
]);

/**
 * The migra template diffs triggers and RLS in `auth`, `realtime` and `storage`, and extension
 * changes in `extensions`, `pgmq`, `tiger` and `topology`; migra never inspects system schemas.
 */
export const MIGRA_EXCLUDED_SCHEMAS: ReadonlyArray<string> = withExactTimescaleSchemas(
  managedSchemasExcept([
    "information_schema",
    "pg_*",
    "auth",
    "realtime",
    "storage",
    "extensions",
    "pgmq",
    "tiger",
    "topology",
  ]),
);

/**
 * For `db lint` and migra's bash fallback. `extensions` is owned by `postgres` and holds user
 * objects, so both still read it.
 */
export const USER_SCHEMA_EXCLUDED_PATTERNS = likeEscapeSchema(
  withExactTimescaleSchemas(managedSchemasExcept(["extensions"])),
);

/** Schemas the RLS advisory skips; user schemas sharing a TimescaleDB prefix are still checked. */
export const ADVISORY_EXCLUDED_SCHEMA_PATTERNS = likeEscapeSchema(
  withExactTimescaleSchemas(MANAGED),
);

/** Schemas a remote `db reset` keeps; it clears `public` object by object instead. */
export const RESET_KEPT_SCHEMA_PATTERNS = likeEscapeSchema([
  ...withExactTimescaleSchemas(MANAGED),
  "public",
]);

/** Installed by the image, an older image, or the hosted platform; a reset must not drop them. */
export const RESET_KEPT_EXTENSIONS: ReadonlyArray<string> = [
  "pg_graphql",
  "pg_net",
  "pg_stat_statements",
  "pgcrypto",
  "pgjwt",
  "pgsodium",
  "plpgsql",
  "supabase_vault",
  "uuid-ossp",
];

/** Roles preserved verbatim by a role dump. */
export const RESERVED_ROLES: ReadonlyArray<string> = [
  "anon",
  "authenticated",
  "authenticator",
  "cli_login_.*",
  "dashboard_user",
  "pgbouncer",
  "postgres",
  "service_role",
  "supabase_.*",
  // Managed by extensions
  "pgsodium_keyholder",
  "pgsodium_keyiduser",
  "pgsodium_keymaker",
  "pgtle_admin",
];
