import { describe, expect, it } from "vitest";

import type { PgConnInput } from "./db-connection.service.ts";
import {
  ALLOWED_CONFIGS,
  buildDataDumpEnv,
  buildRoleDumpEnv,
  buildSchemaDumpEnv,
  expandScript,
  quoteUpperCase,
  toDumpEnv,
  type DumpOptions,
} from "./pg-dump.env.ts";
import { RESERVED_ROLES } from "./supabase-managed.ts";

const CONN: PgConnInput = {
  host: "db.example.supabase.co",
  port: 5432,
  user: "postgres",
  password: 'p"a"ss',
  database: "postgres",
};

const baseOpt: DumpOptions = {
  schema: [],
  keepComments: false,
  excludeTable: [],
  columnInsert: true,
};

describe("toDumpEnv", () => {
  it("maps the connection to PG* env vars (port stringified)", () => {
    expect(toDumpEnv(CONN)).toEqual({
      PGHOST: "db.example.supabase.co",
      PGPORT: "5432",
      PGUSER: "postgres",
      PGPASSWORD: 'p"a"ss',
      PGDATABASE: "postgres",
    });
  });

  it("forwards a remote sslmode=disable without any PEM path", () => {
    const env = toDumpEnv(
      {
        ...CONN,
        sslmode: "disable",
        sslcert: "/certs/client.crt",
        sslkey: "/certs/client.key",
        connectTimeoutSeconds: 3,
      },
      true,
    );
    expect(env["PGSSLMODE"]).toBe("disable");
    expect(env["PGCONNECT_TIMEOUT"]).toBe("3");
    expect(env["PGSSLCERT"]).toBeUndefined();
    expect(env["PGSSLKEY"]).toBeUndefined();
  });

  it("pins verify-full for libpq's system root cert", () => {
    for (const sslmode of [undefined, "require", "verify-ca"])
      expect(toDumpEnv({ ...CONN, sslmode, sslrootcert: "system" }, true)).toMatchObject({
        PGSSLMODE: "verify-full",
        PGSSLROOTCERT: "system",
      });
  });

  it("verifies a require that carries a root CA", () => {
    expect(
      toDumpEnv({ ...CONN, sslmode: "require", sslrootcert: "/certs/root.crt" }, true),
    ).toMatchObject({ PGSSLMODE: "verify-ca", PGSSLROOTCERT: "/certs/root.crt" });
    expect(
      toDumpEnv({ ...CONN, sslmode: "require", sslrootcertInline: "PEM" }, true),
    ).toMatchObject({ PGSSLMODE: "verify-ca", PGSSLROOTCERT_PEM: "PEM" });
    expect(toDumpEnv({ ...CONN, sslmode: "require" }, true)["PGSSLMODE"]).toBe("require");
  });

  it("keeps the root cert and an encrypted key out of a remote dump", () => {
    const env = toDumpEnv(
      {
        ...CONN,
        sslmode: "prefer",
        sslrootcert: "/certs/root.crt",
        sslcert: "/certs/client.crt",
        sslkey: "/certs/client.key",
        sslpassword: "secret",
      },
      true,
    );
    expect(env["PGSSLROOTCERT"]).toBeUndefined();
    expect(env["PGSSLCERT"]).toBeUndefined();
    expect(env["PGSSLKEY"]).toBeUndefined();
  });
});

describe("buildSchemaDumpEnv", () => {
  it("excludes the internal schemas by default and strips comments", () => {
    const env = buildSchemaDumpEnv(CONN, baseOpt);
    // Printed verbatim by `--dry-run`, so the order is pinned too.
    expect(env["EXCLUDED_SCHEMAS"]).toBe(
      "information_schema|pg_*|_analytics|_realtime|_supavisor|auth|etl|extensions|pgbouncer|realtime|storage|supabase_functions|supabase_migrations|cron|dbdev|graphql|graphql_public|net|pgmq|pgsodium|pgsodium_masks|pgtle|repack|tiger|tiger_data|timescaledb_*|_timescaledb_*|topology|vault",
    );
    expect(env["EXTRA_FLAGS"]).toBeUndefined();
    expect(env["EXTRA_SED"]).toBe("/^--/d");
  });

  it("includes only the requested schemas via --schema and keeps comments", () => {
    const env = buildSchemaDumpEnv(CONN, {
      ...baseOpt,
      schema: ["public", "auth"],
      keepComments: true,
    });
    expect(env["EXTRA_FLAGS"]).toBe("--schema=public|auth");
    expect(env["EXCLUDED_SCHEMAS"]).toBeUndefined();
    expect(env["EXTRA_SED"]).toBeUndefined();
  });
});

describe("buildDataDumpEnv", () => {
  it("includes all schemas and excludes the platform schemas by default", () => {
    const env = buildDataDumpEnv(CONN, baseOpt);
    expect(env["INCLUDED_SCHEMAS"]).toBe("*");
    expect(env["EXCLUDED_SCHEMAS"]).toBe(
      "information_schema|pg_*|_analytics|_realtime|_supavisor|etl|extensions|pgbouncer|realtime|supabase_migrations|graphql|graphql_public|pgsodium|pgsodium_masks|pgtle|repack|tiger|tiger_data|timescaledb_*|_timescaledb_*|topology|vault",
    );
    expect(env["EXTRA_FLAGS"]).toBe("--column-inserts --rows-per-insert 100000");
  });

  it("omits column-insert flags when --use-copy is set (columnInsert false)", () => {
    const env = buildDataDumpEnv(CONN, { ...baseOpt, columnInsert: false });
    expect(env["EXTRA_FLAGS"]).toBeUndefined();
  });

  it("limits to selected schemas and appends quoted --exclude-table flags", () => {
    const env = buildDataDumpEnv(CONN, {
      ...baseOpt,
      schema: ["public"],
      excludeTable: ["public.users", "auth.sessions"],
    });
    expect(env["INCLUDED_SCHEMAS"]).toBe("public");
    expect(env["EXCLUDED_SCHEMAS"]).toBeUndefined();
    expect(env["EXTRA_FLAGS"]).toBe(
      '--column-inserts --rows-per-insert 100000 --exclude-table "public"."users" --exclude-table "auth"."sessions"',
    );
  });
});

describe("quoteUpperCase", () => {
  it("quotes each dotted component", () => {
    expect(quoteUpperCase("public.users")).toBe('"public"."users"');
    expect(quoteUpperCase("users")).toBe('"users"');
  });
});

describe("buildRoleDumpEnv", () => {
  it("sets the reserved-roles and allowed-configs lists verbatim", () => {
    const env = buildRoleDumpEnv(CONN, baseOpt);
    expect(env["RESERVED_ROLES"]).toBe(RESERVED_ROLES.join("|"));
    expect(env["ALLOWED_CONFIGS"]).toBe(ALLOWED_CONFIGS.join("|"));
    expect(env["EXTRA_SED"]).toBe("/^--/d");
  });

  it("keeps comments (no EXTRA_SED) when keepComments is true", () => {
    const env = buildRoleDumpEnv(CONN, { ...baseOpt, keepComments: true });
    expect(env["EXTRA_SED"]).toBeUndefined();
  });
});

describe("expandScript", () => {
  it("expands $VAR and ${VAR} forms, ignoring bash defaults", () => {
    const env = { PGHOST: "myhost", EXCLUDED_SCHEMAS: "auth|storage" };
    expect(expandScript('host=$PGHOST excl="${EXCLUDED_SCHEMAS:-}"', env)).toBe(
      'host=myhost excl="auth|storage"',
    );
  });

  it("escapes double quotes in substituted values", () => {
    expect(expandScript("pw=$PGPASSWORD", { PGPASSWORD: 'a"b' })).toBe('pw=a\\"b');
  });

  it("treats an unset variable as empty", () => {
    expect(expandScript("x=${MISSING:-}", {})).toBe("x=");
  });

  it("preserves a $ that is not followed by a name (e.g. a regex end anchor)", () => {
    // `.*$/` must survive intact — the `$` precedes `/`, which is not a var name.
    expect(expandScript("s/^x.*$/-- &/", {})).toBe("s/^x.*$/-- &/");
  });

  it("expands an embedded schema reference inside a sed pattern", () => {
    const out = expandScript('"(${EXCLUDED_SCHEMAS:-})"', { EXCLUDED_SCHEMAS: "auth" });
    expect(out).toBe('"(auth)"');
  });
});
