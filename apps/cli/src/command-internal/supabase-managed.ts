/**
 * Schemas, roles and extensions Supabase manages. Each view below keeps the set its command used
 * before this list existed, except the RLS advisory, which also skips Supabase's internal schemas.
 * Views built with `managedSchemasExcept` pick up a schema added here unless they list it as an
 * exception; the data-dump, `db lint`, migra-fallback and `db reset` lists are written out and need
 * their own update.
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

/** Exact TimescaleDB names, so a user schema sharing the prefix is not caught. */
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

export const managedSchemasExcept = (
  kept: ReadonlyArray<ManagedSchema>,
): ReadonlyArray<ManagedSchema> => MANAGED.filter((schema) => !kept.includes(schema));

/**
 * Schema dumps and `inspect` (as patterns) and pgAdmin diffs (by exact name) keep their earlier
 * set: every managed schema except `pgroonga`.
 */
export const MANAGED_SCHEMAS: ReadonlyArray<string> = managedSchemasExcept(["pgroonga"]);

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

/** Inline `text[]` literal; `E''` keeps escapes without `standard_conforming_strings`. */
export const sqlTextArray = (values: ReadonlyArray<string>): string =>
  `array[${values.map((value) => `E'${value.replaceAll("\\", "\\\\").replaceAll("'", "''")}'`).join(", ")}]::text[]`;

export const MANAGED_SCHEMA_PATTERNS = likeEscapeSchema(MANAGED_SCHEMAS);

/** Data-dump view's exceptions: schemas holding user rows that a data dump keeps. */
export const DATA_DUMP_KEPT_SCHEMAS: ReadonlyArray<ManagedSchema> = [
  "auth",
  "cron",
  "dbdev",
  "net",
  "pgmq",
  "pgroonga",
  "storage",
  "supabase_functions",
];

/**
 * Tables inside {@link DATA_DUMP_KEPT_SCHEMAS} that a default `--data-only` dump skips: the platform
 * migration histories, plus tables `postgres` has no INSERT on so a restore would fail. pg_dump
 * ignores patterns matching nothing, so older storage versions without them are fine.
 */
export const DATA_DUMP_EXCLUDED_TABLES: ReadonlyArray<string> = [
  "auth.schema_migrations",
  "storage.migrations",
  "supabase_functions.migrations",
  "storage.buckets_vectors",
  "storage.vector_indexes",
];

/**
 * Every managed schema except {@link DATA_DUMP_KEPT_SCHEMAS}, listed by hand because `--dry-run`
 * prints it and its order predates this registry; a unit test checks it matches the derived set.
 */
export const DATA_DUMP_EXCLUDED_SCHEMAS: ReadonlyArray<ManagedSchema> = [
  "information_schema",
  "pg_*",
  "graphql",
  "graphql_public",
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
  "etl",
  "extensions",
  "pgbouncer",
  "realtime",
  "supabase_migrations",
  "_analytics",
  "_realtime",
  "_supavisor",
];

/** Migra keeps its earlier set: every managed schema except these, some of which its template diffs. */
export const MIGRA_EXCLUDED_SCHEMAS: ReadonlyArray<string> = withExactTimescaleSchemas(
  managedSchemasExcept([
    "information_schema",
    "pg_*",
    "auth",
    "dbdev",
    "etl",
    "realtime",
    "storage",
    "extensions",
    "pgmq",
    "tiger",
    "topology",
  ]),
);

/** `db lint` and migra's fallback keep their earlier list. */
const USER_SCHEMA_EXCLUDED: ReadonlyArray<ManagedSchema> = [
  "information_schema",
  "pg_*",
  "_analytics",
  "_realtime",
  "_supavisor",
  "pgbouncer",
  "pgmq",
  "pgsodium",
  "pgtle",
  "supabase_migrations",
  "vault",
];

export const USER_SCHEMA_EXCLUDED_PATTERNS = likeEscapeSchema(USER_SCHEMA_EXCLUDED);

/** The only view that grew: the RLS advisory skips every managed schema except these. */
export const ADVISORY_EXCLUDED_SCHEMA_PATTERNS = likeEscapeSchema(
  withExactTimescaleSchemas(managedSchemasExcept(["dbdev", "etl", "tiger_data"])),
);

/**
 * Schemas a remote `db reset` leaves out of its name-based `DROP SCHEMA` loop. Written out apart
 * from the `db lint` list so a change to what lint scans cannot change what a reset drops.
 */
export const RESET_KEPT_SCHEMA_PATTERNS = likeEscapeSchema([
  "information_schema",
  "pg_*",
  "_analytics",
  "_realtime",
  "_supavisor",
  "extensions",
  "pgbouncer",
  "pgmq",
  "pgsodium",
  "pgtle",
  "public",
  "supabase_migrations",
  "vault",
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
