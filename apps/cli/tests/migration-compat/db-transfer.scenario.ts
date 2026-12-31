import type { Scenario, ScenarioCase } from "./scenario.ts";

const version = "20240101000000";
const seed =
  "CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);";
const files = { [`${version}_one.sql`]: "create table public.notes(id int);\n" };
const paths = [
  { name: "push/current", args: ["push"], files: {}, expected: "" },
  { name: "push/dry-run", args: ["push", "--dry-run"], files, expected: "" },
  { name: "push/apply", args: ["push", "--yes"], files, expected: version },
  {
    name: "push/failure",
    args: ["push", "--yes"],
    files: { [`${version}_one.sql`]: "select * from missing_transfer_table;\n" },
    expected: "",
  },
  { name: "pull/declarative", args: ["pull", "--declarative"], files: {}, expected: "" },
] as const;

export const dbTransfer: Scenario = {
  name: "db-transfer",
  argv: ["--workdir", "<workdir>", "db"],
  cases: (["json", "stream-json"] as const).flatMap((format) =>
    paths.map(({ name, args, files, expected }): ScenarioCase => ({
      name: `${name}/${format}`,
      format,
      routes: {},
      exitCode: name === "push/failure" ? 1 : 0,
      args: [...args, "<db>", "--output-format", "<format>"],
      history: { seed, files, expected },
    })),
  ),
};

export const dbTransferPull: Scenario = {
  name: "db-transfer-pull",
  argv: [
    "--workdir",
    "<workdir>",
    "db",
    "pull",
    "--yes",
    "--diff-engine=pg-delta",
    "<db>",
    "--output-format",
    "<format>",
  ],
  cases: (["json", "stream-json"] as const).map((format) => ({
    name: `migration/${format}`,
    format,
    routes: {},
    exitCode: 0,
    shadowDatabase: true,
    files: {
      "supabase/config.toml": 'project_id = "compat-transfer"\n[db]\nshadow_port = <shadow-port>\n',
    },
    history: {
      seed: seed + "CREATE TABLE public.notes(id int);",
      files: {},
      expected: "<version>",
    },
  })),
};

export const dbPullPreflight: Scenario = {
  name: "db-pull-preflight",
  argv: [
    "--workdir",
    "<workdir>",
    "db",
    "pull",
    "--profile",
    "missing-profile",
    "--output-format",
    "<format>",
  ],
  cases: (["json", "stream-json"] as const).flatMap((format) =>
    [false, true].map((experimental): ScenarioCase => ({
      name: `${experimental ? "removed-env" : "missing-profile"}/${format}`,
      format,
      routes: {},
      exitCode: 1,
      withoutAccessToken: true,
      files: experimental ? { "supabase/.env": "SUPABASE_EXPERIMENTAL=1\n" } : {},
    })),
  ),
};

export const dbTransferValidation: Scenario = {
  name: "db-transfer-validation",
  argv: ["db"],
  cases: (["json", "stream-json", "yaml", "toml"] as const).flatMap((format) =>
    [
      ["push", "--local", "--remote"],
      ["pull", "--declarative", "--diff-engine=migra"],
      ["pull", "--use-pg-delta"],
    ].map((args): ScenarioCase => ({
      name: `${args[0]}/${args[1]}/${format}`,
      format,
      routes: {},
      exitCode: 1,
      args: [...args, "--output-format", "<format>"],
    })),
  ),
};
