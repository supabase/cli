import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const remote = `--remote=${ref}`;
const timestamps = { created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z" };
const putVariable = (status = 200) => ({
  [`PUT /v2/projects/${ref}/environments/development/variables/SITE_URL`]: {
    required: true,
    status,
    body: {
      data: {
        type: "environment_variable",
        id: "SITE_URL",
        attributes: { value: "https://preview.example.com", ...timestamps },
      },
    },
  },
});
const visible = ["--environment", "development", "--visible"];
const variable = ["SITE_URL", "https://preview.example.com"];

// The harness ignores stdin, so a secret with no argument reads an empty value. Prompts and piped
// secrets are covered by `set.integration.test.ts`.
const rows: readonly Omit<ScenarioCase, "format">[] = [
  {
    name: "visible",
    args: [remote, ...visible, "--yes", ...variable],
    exitCode: 0,
    routes: putVariable(),
  },
  { name: "visible-no-consent", args: [remote, ...visible, ...variable], exitCode: 1, routes: {} },
  {
    name: "visible-put-error",
    args: [remote, ...visible, "--yes", ...variable],
    exitCode: 1,
    routes: putVariable(400),
  },
  {
    name: "secret-argument",
    args: [remote, "--environment", "production", "--yes", "STRIPE_SECRET_KEY", "fixture"],
    exitCode: 1,
    routes: {},
  },
  {
    name: "secret-empty-stdin",
    args: [remote, "--environment", "production", "--yes", "STRIPE_SECRET_KEY"],
    exitCode: 1,
    routes: {},
  },
  {
    name: "invalid-name",
    args: ["--environment", "production", "--yes", "SUPABASE_URL"],
    exitCode: 1,
    routes: {},
  },
];

export const envSet: Scenario = {
  name: "env-set",
  argv: ["env", "set", "--output-format", "<format>"],
  cases: (["json", "stream-json"] as const).flatMap((format) =>
    rows.map((row) => ({
      ...row,
      format,
      name: `${format}/${row.name}`,
      // `--remote` looks the project up to describe the target; 404 leaves it unverified.
      routes: row.args?.includes(remote)
        ? { [`GET /v1/projects/${ref}`]: { status: 404, body: {} }, ...row.routes }
        : row.routes,
      files: { "supabase/config.toml": "[experimental.environments]\nenabled = true\n" },
    })),
  ),
};
