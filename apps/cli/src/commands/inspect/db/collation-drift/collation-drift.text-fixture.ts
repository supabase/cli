import type { PgMockState } from "../../../../../../cli-e2e/src/server/pg-mock.ts";

export const collationDriftTextFixture = {
  type: "simple-query-fixtures",
  fixtures: [
    {
      matches: (sql) =>
        sql.trim() === "SELECT current_setting('server_version_num')::int AS server_version_num",
      fixture: {
        columns: ["server_version_num"],
        typeOids: [23],
        rows: [["150000"]],
      },
    },
    {
      matches: (sql) =>
        sql.startsWith("WITH key_collations AS (") &&
        sql.includes("pg_database_collation_actual_version(oid)"),
      fixture: {
        columns: [
          "database",
          "name",
          "table",
          "columns",
          "collation",
          "stored_version",
          "current_version",
          "can_refresh",
          "key_type",
          "size",
        ],
        typeOids: [25, 25, 25, 25, 25, 25, 25, 16, 25, 25],
        rows: [
          [
            "postgres",
            "public.customers_email_key",
            "public.customers",
            "email",
            "default",
            "2.36",
            "2.37",
            "t",
            "UNIQUE",
            "128 kB",
          ],
          [
            "postgres",
            "public.products_name_idx",
            "public.products",
            "name",
            "public.catalog_sort",
            "153.120",
            "153.128",
            "f",
            "",
            "64 kB",
          ],
        ],
      },
    },
  ],
} satisfies PgMockState;
