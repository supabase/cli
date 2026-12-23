import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const remote = `--remote=${ref}`;
const project = { [`GET /v1/projects/${ref}`]: { body: { id: ref, ref, name: "Fixture" } } };
const notebooks = `/v2/projects/${ref}/notebooks`;
const id = "44444444-4444-4444-8444-444444444444";
const file = { content: { cells: [{ id: "cell-1", type: "markdown", text: "# Hello" }] } };
const notebook = {
  type: "notebook",
  id,
  attributes: {
    name: "sales",
    description: null,
    favorite: false,
    inserted_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    owner: null,
    updated_by: null,
    url: `https://supabase.com/dashboard/project/${ref}/notebooks/${id}`,
    content: { schema_version: 1, ...file.content },
  },
};
const list = {
  required: true,
  body: { data: [], links: { first: null, last: null, prev: null, next: null } },
};
const resource = { required: true, body: { data: notebook } };
const config = {
  ...project,
  [`GET /v1/projects/${ref}/billing/addons`]: {
    body: { selected_addons: [], available_addons: [] },
  },
  [`GET /v2/projects/${ref}/config`]: {
    required: true,
    body: { data: { type: "project_config", id: ref, attributes: { api: { max_rows: 1000 } } } },
  },
};

export const fileTransfer: Scenario = {
  name: "file-transfer",
  argv: [],
  cases: (["json", "stream-json"] as const).flatMap((format) => {
    const pull = (name: string, args: string[], exitCode: number): ScenarioCase => ({
      name: `pull/${format}/${name}`,
      format,
      exitCode,
      args: ["pull", remote, "--output-format", format, ...args],
      files: { "supabase/config.toml": 'project_id = "fixture"\n[api]\nmax_rows = 250\n' },
      routes: name === "unsupported" ? {} : config,
      normalizeStdout: (stdout, _, path) =>
        path.sep === "\\"
          ? stdout.replaceAll(
              '"config_path":"supabase\\\\config.toml"',
              '"config_path":"supabase/config.toml"',
            )
          : stdout,
    });
    return [
      pull("preview", ["--dry-run", "--with-migration-history"], 0),
      pull("refusal", [], 1),
      pull("unsupported", ["-o", "json"], 1),
      ...["pull", "push"].flatMap((leaf) => {
        const push = leaf === "push";
        const run = (
          name: string,
          legacy?: string,
          failure = false,
          standalone = false,
        ): ScenarioCase => ({
          name: `notebooks-${leaf}/${format}/${name}`,
          format: standalone || (!failure && legacy && legacy !== "pretty") ? "text" : format,
          exitCode: failure ? 1 : 0,
          args: [
            "notebooks",
            leaf,
            ...(push ? ["sales", "--yes"] : [id]),
            remote,
            ...(standalone ? [] : ["--output-format", format]),
            ...(legacy ? ["-o", legacy] : []),
            ...(name === "missing-token" ? ["--agent=yes"] : []),
          ],
          withoutAccessToken: name === "missing-token",
          dashboardOnServer: name === "missing-token",
          files: push ? { "supabase/notebooks/sales.json": JSON.stringify(file) } : {},
          routes:
            legacy === "env" || name === "missing-token"
              ? {}
              : {
                  ...project,
                  ...(push ? { [`GET ${notebooks}?page%5Bsize%5D=100&sort=name`]: list } : {}),
                  [push ? `POST ${notebooks}` : `GET ${notebooks}/${id}`]: failure
                    ? { required: true, status: 403, body: { message: "Forbidden" } }
                    : resource,
                },
          normalizeStdout: (stdout, workdir, path) => {
            const dir = path.join(workdir, "supabase", "notebooks");
            const escaped = JSON.stringify(dir).slice(1, -1);
            return stdout
              .replaceAll(`/private${escaped}`, "<notebooks>")
              .replaceAll(escaped, "<notebooks>")
              .replaceAll(dir, "<notebooks>");
          },
        });
        return [
          ...(format === "json"
            ? ["json", "yaml", "toml"].flatMap((flag) => [
                run(`standalone-${flag}`, flag, false, true),
                run(`standalone-denied-${flag}`, flag, true, true),
              ])
            : []),
          run("ok"),
          run("denied", undefined, true),
          run("mixed-denied", "yaml", true),
          run("mixed-denied-json", "json", true),
          run("mixed-denied-toml", "toml", true),
          run("missing-token", "yaml", true),
          run("env", "env", true),
          ...["pretty", "json", "yaml", "toml"].map((flag) => run(flag, flag)),
        ];
      }),
    ];
  }),
};
