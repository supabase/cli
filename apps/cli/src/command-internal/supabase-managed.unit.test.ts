import { describe, expect, it } from "vitest";

import {
  DATA_DUMP_EXCLUDED_SCHEMAS,
  DATA_DUMP_KEPT_SCHEMAS,
  MANAGED_SCHEMAS,
  ADVISORY_EXCLUDED_SCHEMA_PATTERNS,
  MANAGED_SCHEMA_PATTERNS,
  MIGRA_EXCLUDED_SCHEMAS,
  RESET_KEPT_SCHEMA_PATTERNS,
  USER_SCHEMA_EXCLUDED_PATTERNS,
  likeEscapeSchema,
  managedSchemasExcept,
  sqlTextArray,
} from "./supabase-managed.ts";

describe("likeEscapeSchema", () => {
  it("escapes underscores as literals and stars as the any-character wildcard", () => {
    expect(likeEscapeSchema(["pg_*"])).toEqual(["pg\\_%"]);
    expect(likeEscapeSchema(["_timescaledb_*"])).toEqual(["\\_timescaledb\\_%"]);
    expect(likeEscapeSchema(["timescaledb_*"])).toEqual(["timescaledb\\_%"]);
    expect(likeEscapeSchema(["supabase_functions"])).toEqual(["supabase\\_functions"]);
  });

  it("escapes backslashes before LIKE metacharacters", () => {
    expect(likeEscapeSchema([String.raw`custom\schema`])).toEqual([String.raw`custom\\schema`]);
    expect(likeEscapeSchema([String.raw`custom\_schema`])).toEqual([String.raw`custom\\\_schema`]);
  });

  it("leaves a plain schema name untouched", () => {
    expect(likeEscapeSchema(["auth"])).toEqual(["auth"]);
  });
});

const sorted = (values: ReadonlyArray<string>) => [...values].sort();

const LINT_EXCLUDED = [
  String.raw`information\_schema`,
  String.raw`pg\_%`,
  String.raw`\_analytics`,
  String.raw`\_realtime`,
  String.raw`\_supavisor`,
  "pgbouncer",
  "pgmq",
  "pgsodium",
  "pgtle",
  String.raw`supabase\_migrations`,
  "vault",
];

// Each command's exact list is pinned, so a change to the shared registry shows up per command.
describe("managed-schema views", () => {
  it("writes out the data-dump list as the registry minus its exceptions", () => {
    expect(sorted(DATA_DUMP_EXCLUDED_SCHEMAS)).toEqual(
      sorted(managedSchemasExcept(DATA_DUMP_KEPT_SCHEMAS)),
    );
  });

  it("escapes quotes and backslashes in SQL text arrays", () => {
    expect(sqlTextArray(["a'b", "c\\_d"])).toBe("array[E'a''b', E'c\\\\_d']::text[]");
  });

  it("keeps each command on its own documented list", () => {
    expect({
      schemaDump: sorted(MANAGED_SCHEMAS),
      dataDump: sorted(DATA_DUMP_EXCLUDED_SCHEMAS),
      migra: sorted(MIGRA_EXCLUDED_SCHEMAS),
      userSchemas: sorted(USER_SCHEMA_EXCLUDED_PATTERNS),
      reset: sorted(RESET_KEPT_SCHEMA_PATTERNS),
      advisory: sorted(ADVISORY_EXCLUDED_SCHEMA_PATTERNS),
    }).toEqual({
      schemaDump: sorted([
        "information_schema",
        "pg_*",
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
        "cron",
        "dbdev",
        "graphql",
        "graphql_public",
        "net",
        "pgmq",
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
      ]),
      dataDump: sorted([
        "information_schema",
        "pg_*",
        "_analytics",
        "_realtime",
        "_supavisor",
        "etl",
        "extensions",
        "pgbouncer",
        "realtime",
        "supabase_migrations",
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
      ]),
      migra: sorted([
        "_analytics",
        "_realtime",
        "_supavisor",
        "pgbouncer",
        "supabase_functions",
        "supabase_migrations",
        "cron",
        "graphql",
        "graphql_public",
        "net",
        "pgroonga",
        "pgsodium",
        "pgsodium_masks",
        "pgtle",
        "repack",
        "tiger_data",
        "vault",
        "timescaledb_experimental",
        "timescaledb_information",
        "_timescaledb_cache",
        "_timescaledb_catalog",
        "_timescaledb_config",
        "_timescaledb_debug",
        "_timescaledb_functions",
        "_timescaledb_internal",
      ]),
      userSchemas: sorted(LINT_EXCLUDED),
      reset: sorted([
        String.raw`information\_schema`,
        String.raw`pg\_%`,
        String.raw`\_analytics`,
        String.raw`\_realtime`,
        String.raw`\_supavisor`,
        "extensions",
        "pgbouncer",
        "pgmq",
        "pgsodium",
        "pgtle",
        "public",
        String.raw`supabase\_migrations`,
        "vault",
      ]),
      advisory: sorted([
        "information\\_schema",
        "pg\\_%",
        "\\_analytics",
        "\\_realtime",
        "\\_supavisor",
        "auth",
        "extensions",
        "pgbouncer",
        "realtime",
        "storage",
        "supabase\\_functions",
        "supabase\\_migrations",
        "cron",
        "graphql",
        "graphql\\_public",
        "net",
        "pgmq",
        "pgroonga",
        "pgsodium",
        "pgsodium\\_masks",
        "pgtle",
        "repack",
        "tiger",
        "topology",
        "vault",
        "timescaledb\\_experimental",
        "timescaledb\\_information",
        "\\_timescaledb\\_cache",
        "\\_timescaledb\\_catalog",
        "\\_timescaledb\\_config",
        "\\_timescaledb\\_debug",
        "\\_timescaledb\\_functions",
        "\\_timescaledb\\_internal",
      ]),
    });
    expect(MANAGED_SCHEMA_PATTERNS).toEqual(likeEscapeSchema(MANAGED_SCHEMAS));
  });
});
