import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `/v1/projects/${ref}`;
const files = { "supabase/config.toml": 'project_id = "fixture"\n[api]\nmax_rows = 250\n' };
const json = { "supabase/config.jsonc": '{"project_id":"fixture"}\n' };
const remote = `--remote=${ref}`;
const read = `GET /v2/projects/${ref}/config`;
const routes = {
  [`GET ${project}`]: { body: { id: ref, ref, name: "Fixture" } },
  [`GET ${project}/billing/addons`]: { body: { selected_addons: [], available_addons: [] } },
  [read]: {
    required: true,
    body: { data: { type: "project_config", id: ref, attributes: { api: { max_rows: 1000 } } } },
  },
};

export const configOperations: Scenario = {
  name: "config",
  argv: ["config"],
  cases: (["json", "stream-json"] as const).flatMap((format) => {
    const run = (
      name: string,
      args: string[],
      exitCode = 0,
      fixture: Partial<ScenarioCase> = {},
    ): ScenarioCase => ({
      name: `${format}/${name}`,
      format,
      args: [...args, "--output-format", format],
      exitCode,
      files,
      routes: {},
      normalizeStdout: (stdout, workdir) => {
        const root = JSON.stringify(workdir).slice(1, -1);
        return stdout
          .replaceAll(`/private${root}`, "<workdir>")
          .replaceAll(root, "<workdir>")
          .replaceAll("<workdir>\\\\supabase\\\\config.", "<workdir>/supabase/config.");
      },
      ...fixture,
    });
    return [
      run("validate", ["validate"]),
      run("invalid", ["validate", "--resolve-env"], 1, {
        files: { "supabase/config.toml": "[api\n" },
      }),
      run("convert-preview", ["convert", "--dry-run"]),
      run("convert-write", ["convert"]),
      run("convert-noop", ["convert"], 0, { files: json }),
      run("toml-preview", ["convert", "--to", "toml", "--dry-run"], 0, { files: json }),
      run("toml-write", ["convert", "--to", "toml"], 0, { files: json }),
      run("toml-noop", ["convert", "--to", "toml"]),
      run("diff", ["diff", remote, "--exit-code"], 2, { routes }),
      run("pull-preview", ["pull", remote, "--dry-run"], 0, { routes }),
      run("pull-write", ["pull", remote, "--force"], 0, { routes }),
      run("push", ["push", remote, "--yes"], 0, {
        routes: {
          ...routes,
          [`PATCH ${project}/postgrest`]: {
            required: true,
            body: {
              db_schema: "",
              db_extra_search_path: "",
              max_rows: 250,
              db_pool: null,
              db_pool_acquisition_timeout: null,
              db_pool_max_lifetime: null,
              db_pool_max_idletime: null,
            },
          },
        },
      }),
      run("push-yaml", ["push", remote, "--yes", "-o", "yaml"], 0, {
        format: "text",
        routes: {
          ...routes,
          [`PATCH ${project}/postgrest`]: {
            required: true,
            body: {
              db_schema: "",
              db_extra_search_path: "",
              max_rows: 250,
              db_pool: null,
              db_pool_acquisition_timeout: null,
              db_pool_max_lifetime: null,
              db_pool_max_idletime: null,
            },
          },
        },
      }),
      run("push-refused", ["push", remote], 1, { routes }),
      ...["diff", "pull", "push"].map((leaf) =>
        run(`${leaf}-denied`, [leaf, remote], 1, {
          routes: {
            ...routes,
            [read]: { required: true, status: 403, body: { message: "Denied" } },
          },
        }),
      ),
      ...["validate", "convert", "diff", "pull"].map((leaf) =>
        run(`${leaf}-table`, [leaf, "-o", "table"], 1),
      ),
      ...["validate", "convert", "diff", "pull", "push"].map((leaf) =>
        run(`${leaf}-legacy`, [leaf, "-o", "yaml"], 1),
      ),
    ];
  }),
};
