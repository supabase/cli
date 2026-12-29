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
        "supabase/config.toml": 'project_id = "compat-squash-two"\n[db]\nshadow_port = 57439\n',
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

const fetched = `${setup} INSERT INTO supabase_migrations.schema_migrations VALUES ('${first}', 'one', ARRAY['select 42']);`;
const fetchHistory = {
  yes: { seed: fetched, files, expected: first },
  no: { seed: fetched, files, expected: first },
  empty: { seed: setup, files: {}, expected: "" },
  "partial-write": {
    seed: `${fetched} INSERT INTO supabase_migrations.schema_migrations VALUES ('${second}', '../invalid', ARRAY['select 2']);`,
    files,
    expected: `${first}\n${second}`,
  },
};

export const migrationFetch: Scenario = {
  name: "migration-fetch",
  argv: ["--workdir", "<workdir>"],
  cases: [
    ...(["json", "stream-json"] as const).flatMap((format) =>
      (["yes", "no", "empty", "partial-write"] as const).map((action) => ({
        name: `${format}/${action}`,
        format,
        args: [
          action === "no" ? "migrations" : "migration",
          "fetch",
          "<db>",
          "--output-format",
          "<format>",
        ],
        routes: {},
        stdin: action === "no" ? "n\n" : "y\n",
        history: fetchHistory[action],
        exitCode: action === "no" || action === "partial-write" ? 1 : 0,
      })),
    ),
    ...formats.map((format) => ({
      name: `${format}/invalid-flags`,
      format,
      args: ["migrations", "fetch", "--local", "--remote", "--output-format", "<format>"],
      routes: {},
      exitCode: 1,
    })),
  ],
};

export const migrationFetchMixed: Scenario = {
  name: "migration-fetch-mixed",
  argv: ["--workdir", "<workdir>", "migration", "fetch", "<db>", "-o", "yaml"],
  cases: (["json", "stream-json"] as const).flatMap((format) =>
    (["yes", "no"] as const).map((answer) => ({
      name: `${format}/${answer}`,
      args: ["--output-format", format],
      format: answer === "yes" ? "text" : format,
      routes: {},
      stdin: `${answer}\n`,
      history: fetchHistory[answer],
      exitCode: answer === "yes" ? 0 : 1,
    })),
  ),
};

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
