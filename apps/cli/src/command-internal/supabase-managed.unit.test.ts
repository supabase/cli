import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { migraDiffScript } from "../commands/db/shared/migra.deno-templates.ts";
import {
  DATA_DUMP_EXCLUDED_SCHEMAS,
  MANAGED_SCHEMAS,
  ADVISORY_EXCLUDED_SCHEMA_PATTERNS,
  MANAGED_SCHEMA_PATTERNS,
  MIGRA_EXCLUDED_SCHEMAS,
  RESET_KEPT_SCHEMA_PATTERNS,
  USER_SCHEMA_EXCLUDED_PATTERNS,
  likeEscapeSchema,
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

const sourceFiles = (dir: string): ReadonlyArray<string> =>
  readdirSync(dir, { recursive: true, encoding: "utf8" })
    .filter((file) => file.endsWith(".ts") && !file.endsWith(".test.ts"))
    .map((file) => join(dir, file));

const difference = (view: ReadonlyArray<string>, base: ReadonlyArray<string>) => ({
  dropped: base.filter((entry) => !view.includes(entry)),
  added: view.filter((entry) => !base.includes(entry)),
});

describe("MANAGED_SCHEMAS", () => {
  it("is the only managed-schema list, and each command differs from it only as documented", () => {
    expect({
      dataDump: difference(DATA_DUMP_EXCLUDED_SCHEMAS, MANAGED_SCHEMAS),
      migra: difference(MIGRA_EXCLUDED_SCHEMAS, MANAGED_SCHEMAS),
      userSchemas: difference(USER_SCHEMA_EXCLUDED_PATTERNS, MANAGED_SCHEMA_PATTERNS),
      advisory: difference(ADVISORY_EXCLUDED_SCHEMA_PATTERNS, MANAGED_SCHEMA_PATTERNS),
      reset: difference(RESET_KEPT_SCHEMA_PATTERNS, MANAGED_SCHEMA_PATTERNS),
    }).toEqual({
      dataDump: {
        dropped: ["auth", "storage", "supabase_functions", "cron", "net", "pgmq"],
        added: [],
      },
      migra: {
        dropped: [
          "information_schema",
          "pg_*",
          "auth",
          "extensions",
          "realtime",
          "storage",
          "pgmq",
          "tiger",
          "timescaledb_*",
          "_timescaledb_*",
          "topology",
        ],
        added: [
          "timescaledb_experimental",
          "timescaledb_information",
          "_timescaledb_cache",
          "_timescaledb_catalog",
          "_timescaledb_config",
          "_timescaledb_debug",
          "_timescaledb_functions",
          "_timescaledb_internal",
        ],
      },
      userSchemas: {
        dropped: ["extensions", String.raw`timescaledb\_%`, String.raw`\_timescaledb\_%`],
        added: [
          String.raw`timescaledb\_experimental`,
          String.raw`timescaledb\_information`,
          String.raw`\_timescaledb\_cache`,
          String.raw`\_timescaledb\_catalog`,
          String.raw`\_timescaledb\_config`,
          String.raw`\_timescaledb\_debug`,
          String.raw`\_timescaledb\_functions`,
          String.raw`\_timescaledb\_internal`,
        ],
      },
      advisory: {
        dropped: [String.raw`timescaledb\_%`, String.raw`\_timescaledb\_%`],
        added: [
          String.raw`timescaledb\_experimental`,
          String.raw`timescaledb\_information`,
          String.raw`\_timescaledb\_cache`,
          String.raw`\_timescaledb\_catalog`,
          String.raw`\_timescaledb\_config`,
          String.raw`\_timescaledb\_debug`,
          String.raw`\_timescaledb\_functions`,
          String.raw`\_timescaledb\_internal`,
        ],
      },
      reset: {
        dropped: [String.raw`timescaledb\_%`, String.raw`\_timescaledb\_%`],
        added: [
          String.raw`timescaledb\_experimental`,
          String.raw`timescaledb\_information`,
          String.raw`\_timescaledb\_cache`,
          String.raw`\_timescaledb\_catalog`,
          String.raw`\_timescaledb\_config`,
          String.raw`\_timescaledb\_debug`,
          String.raw`\_timescaledb\_functions`,
          String.raw`\_timescaledb\_internal`,
          "public",
        ],
      },
    });

    // The migra template diffs the managed schemas the migra view leaves visible to it.
    for (const schema of [
      "auth",
      "realtime",
      "storage",
      "extensions",
      "pgmq",
      "tiger",
      "topology",
    ]) {
      expect(migraDiffScript).toContain(`"${schema}"`);
    }

    const copies = sourceFiles(join(import.meta.dirname, "..")).filter(
      (file) =>
        !file.endsWith("supabase-managed.ts") &&
        // Vendored splinter lint SQL, run as-is.
        !file.endsWith("advisors.lints-sql.ts") &&
        readFileSync(file, "utf8").includes("pgsodium_masks"),
    );
    expect(copies).toEqual([]);
  });
});
