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

// The baseline was recorded on POSIX. Check the full PowerShell command independently
// before substituting the recorded command, without reserializing the JSON payload.
function normalizeWindowsUndo(name: string, stdout: string): string {
  const toToml = name === "toml-preview" || name === "toml-write";
  if (!toToml && name !== "convert-preview" && name !== "convert-write") return stdout;
  const source = toToml ? "supabase/config.jsonc" : "supabase/config.toml";
  const target = toToml ? "supabase/config.toml" : "supabase/config.jsonc";
  const prefix = name.endsWith("-preview") ? "To undo after converting" : "To undo";
  const windows = `${prefix}, run: Move-Item -LiteralPath ${source}.bak -Destination ${source}; if ($?) { Remove-Item -LiteralPath ${target} }"`;
  if (!stdout.includes(windows))
    throw new Error(`Missing expected PowerShell undo warning for ${name}`);
  return stdout.replace(
    windows,
    `${prefix}, run: mv -- ${source}.bak ${source} && rm -- ${target}"`,
  );
}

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
      normalizeStdout: (stdout, workdir, path) => {
        const root = JSON.stringify(workdir).slice(1, -1);
        const normalized =
          path.sep !== "\\"
            ? stdout
            : name === "pull-preview" || name === "pull-write"
              ? stdout.replace(
                  '"config_path":"supabase\\\\config.toml"',
                  '"config_path":"supabase/config.toml"',
                )
              : normalizeWindowsUndo(name, stdout);
        return normalized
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
      run("push-mixed-denied", ["push", remote, "-o", "yaml"], 1, {
        routes: { ...routes, [read]: { required: true, status: 403, body: { message: "Denied" } } },
      }),
      ...(format === "stream-json"
        ? ["diff", "pull", "push"].map((leaf) =>
            run(`${leaf}-missing-token`, [leaf, remote, "--agent=yes", "-o", "yaml"], 1, {
              withoutAccessToken: true,
              dashboardUrl: "https://dashboard.example.test/app",
            }),
          )
        : []),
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
