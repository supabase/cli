import type { Scenario, ScenarioCase } from "./scenario.ts";

const version = "20260101000000";
const history = {
  seed: "CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations(version text primary key); INSERT INTO supabase_migrations.schema_migrations VALUES ('20250101000000'); CREATE TABLE public.example(id integer);",
  files: { [`${version}_example.sql`]: "CREATE TABLE public.example(id integer);\n" },
  expected: version,
};

const partialReplay = {
  ...history,
  files: { ...history.files, "20260201000000_fail.sql": "SELECT 1 / 0;\n" },
};

// A standalone -o does not select the JSON envelope. Compare the raw text, including silence.
export const dbResetFormats: Scenario = {
  name: "db-reset-formats",
  argv: ["db", "reset", "--agent=no", "<db>"],
  cases: ["default", "pretty", "json", "yaml", "toml", "env"].flatMap((flag) => {
    const run = (
      name: string,
      args: string[],
      exitCode: number,
      database: ScenarioCase["history"],
    ): ScenarioCase => ({
      name: `${flag}/${name}`,
      args: [...(flag === "default" ? [] : ["-o", flag]), ...args],
      format: "text",
      exitCode,
      routes: {},
      files: {
        "supabase/config.toml": 'project_id = "compat-reset"\n',
        "supabase/seed.sql": "INSERT INTO public.example VALUES (1);\n",
      },
      history: database,
    });
    return [
      run("replay", ["--yes"], 0, history),
      run("declined", [], 1, { ...history, expected: "20250101000000" }),
      run("apply-error", ["--yes"], 1, partialReplay),
    ];
  }),
};

export const dbReset: Scenario = {
  name: "db-reset",
  argv: ["db", "reset", "--agent=no"],
  cases: (["json", "stream-json"] as const).flatMap((format) => {
    const run = (
      name: string,
      args: string[],
      exitCode: number,
      database?: ScenarioCase["history"],
    ): ScenarioCase => ({
      name: `${format}/${name}`,
      args: ["--output-format", format, ...args],
      format,
      exitCode,
      routes: {},
      files: { "supabase/config.toml": 'project_id = "compat-reset"\n' },
      ...(database ? { history: database } : {}),
    });
    return [
      run("invalid", ["--local", "--last", "-1"], 1),
      run("linked-invalid", ["--remote", "--version", "bad"], 1),
      run("declined", ["<db>"], 1, { ...history, expected: "20250101000000" }),
      run("replay", ["<db>", "--yes", "--no-seed"], 0, history),
      run("version", ["<db>", "--yes", "--version", version], 0, partialReplay),
      {
        ...run("mixed", ["<db>", "--yes", "-o", "yaml"], 0, history),
        format: "yaml" as const,
      },
      run("apply-error", ["<db>", "--yes", "-o", "yaml"], 1, partialReplay),
    ];
  }),
};
