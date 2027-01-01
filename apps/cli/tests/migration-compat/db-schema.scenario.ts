import type { Scenario, ScenarioCase } from "./scenario.ts";

const config = {
  "supabase/config.toml": 'project_id = "compat-schema"\n[db]\nshadow_port = <shadow-port>\n',
};
const history = {
  seed: "CREATE SCHEMA supabase_migrations; CREATE TABLE supabase_migrations.schema_migrations(version text primary key); CREATE TABLE public.example(id integer);",
  files: {},
  expected: "",
};
const table = "CREATE TABLE public.example(id integer);\n";
const desired = { ...config, "supabase/schemas/public.sql": table };
const converged = { ...desired, "supabase/migrations/20260101000000_example.sql": table };
const sync = ["schema", "declarative", "sync"];
const generate = ["schema", "declarative", "generate"];
export const dbSchema: Scenario = {
  name: "db-schema",
  argv: ["db", "--agent=no", "--output-format", "<format>"],
  cases: (["json", "stream-json"] as const).flatMap((format) => {
    const run = (
      name: string,
      args: string[],
      exitCode: number,
      options: Partial<ScenarioCase> = {},
    ): ScenarioCase => ({
      name: `${format}/${name}`,
      args,
      format,
      exitCode,
      routes: {},
      files: config,
      ...options,
    });
    return [
      run("sync-drift", [...sync, "--exit-code"], 2, { shadowDatabase: true, files: desired }),
      run("sync-empty", [...sync, "--exit-code"], 0, { shadowDatabase: true, files: converged }),
      run("generate", [...generate, "<db>", "-s", "public"], 0, { history }),
      run("diff", ["diff", "<db>", "--use-pg-delta", "-s", "public"], 0, {
        history,
        shadowDatabase: true,
      }),
      run("diff-explicit", ["diff", "--from", "<url>", "--to", "<url>"], 0, { history }),
      run(
        "diff-written",
        ["diff", "--from", "<url>", "--to", "<url>", "--output", "review.sql"],
        0,
        { history },
      ),
      run("diff-invalid", ["diff", "--from", "local"], 1),
      run("generate-invalid", [...generate, "<db>", "--password", "fixture"], 1, { history }),
      run("sync-invalid", [...sync, "--apply", "--no-apply"], 1),
    ];
  }),
};
