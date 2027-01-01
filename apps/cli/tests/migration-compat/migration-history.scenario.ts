import type { Scenario, ScenarioCase } from "./scenario.ts";

const first = "20240101000000";
const second = "20240102000000";
const setup = `CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations(version text primary key, name text, statements text[]);`;
const add = (v: string) =>
  `INSERT INTO supabase_migrations.schema_migrations(version) VALUES ('${v}');`;
const files = { [`${first}_one.sql`]: "select 1;\n" };
const pair = { ...files, [`${second}_two.sql`]: "select 2;\n" };
const paths = [
  { name: "list", args: ["list"], seed: setup + add(second), files, expected: second },
  {
    name: "repair",
    args: ["repair", first, "--status", "applied", "--yes"],
    seed: setup,
    files,
    expected: first,
  },
  { name: "squash", args: ["squash", "--yes"], seed: setup, files, expected: first },
  { name: "up", args: ["up", "--yes"], seed: setup, files, expected: first },
  {
    name: "down",
    args: ["down", "--yes"],
    seed: setup + add(first) + add(second),
    files: pair,
    expected: first,
  },
] as const;

export const migrationHistorySquash: Scenario = {
  name: "migration-history-squash",
  argv: ["--workdir", "<workdir>", "migration"],
  cases: [
    {
      name: "squash/json/merge-two",
      shadowDatabase: true,
      files: {
        "supabase/config.toml":
          'project_id = "compat-squash-two"\n[db]\nshadow_port = <shadow-port>\n',
      },
      format: "json",
      args: ["squash", "--yes", "<db>", "--output-format", "json"],
      exitCode: 0,
      routes: {},
      history: { seed: setup + add(first) + add(second), files: pair, expected: second },
    },
  ],
};

export const migrationHistoryRefusal: Scenario = {
  name: "migration-history-refusal",
  argv: ["--workdir", "<workdir>", "migrations"],
  cases: (["json", "stream-json"] as const).map((format) => ({
    name: `up/${format}/consent-required`,
    format,
    routes: {},
    args: ["up", "<db>", "--output-format", "<format>"],
    exitCode: 1,
    history: { seed: setup + add(first), files: pair, expected: first },
  })),
};

export const migrationHistoryFailures = {
  name: "migration-history-failures",
  argv: ["--workdir", "<workdir>", "migrations"],
  cases: [
    {
      name: "up failure retains only committed versions",
      code: "MigrationApplyError",
      format: "json",
      routes: {},
      args: ["up", "<db>", "--yes", "--output-format", "<format>"],
      exitCode: 1,
      history: {
        seed: setup,
        files: {
          ...files,
          [`${second}_two.sql`]: "select * from missing_migration_fixture_table;\n",
        },
        expected: first,
      },
    },
  ],
} satisfies Omit<Scenario, "cases"> & {
  readonly cases: ReadonlyArray<ScenarioCase & { readonly code: string }>;
};

const commands = ["list", "repair", "squash", "up", "down"] as const;
const formats = ["json", "stream-json", "yaml", "toml"] as const;

export const migrationHistoryDatabase: Scenario = {
  name: "migration-history-database",
  argv: ["--workdir", "<workdir>", "migration"],
  cases: paths.flatMap(({ name, args, ...history }) =>
    (["json", "stream-json"] as const).map((format) => ({
      name: `${name}/${format}/success`,
      format,
      routes: {},
      history,
      exitCode: 0,
      args: [...args, "<db>", "--output-format", "<format>"],
    })),
  ),
};

export const migrationHistory: Scenario = {
  name: "migration-history-target-failure",
  argv: ["migrations"],
  cases: commands.flatMap((command) =>
    formats.map((format) => ({
      name: `${command}/${format}/${format === "yaml" || format === "toml" ? "unsupported-format" : "conflicting-targets"}`,
      args: [
        command,
        ...(command === "repair" ? ["--status", "reverted"] : []),
        "--local",
        "--remote",
        "--output-format",
        "<format>",
      ],
      format,
      exitCode: 1,
      routes: {},
    })),
  ),
};
