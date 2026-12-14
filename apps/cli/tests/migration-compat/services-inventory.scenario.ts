import type { Scenario, ScenarioCase } from "./scenario.ts";

const files = { "supabase/config.toml": 'project_id = "inventory"\n[db]\nmajor_version = 17\n' };
const ref = "abcdefghijklmnopqrst";
const project = `/v1/projects/${ref}`;
const linkedFiles = {
  ...files,
  "supabase/.temp/project-ref": ref,
  "supabase/.link.json": JSON.stringify({
    project: { ref, name: "Inventory", organization_id: "org-id", organization_slug: "org" },
    active_branch: { ref },
    fetchedAt: "2026-03-13T12:00:00.000Z",
  }),
};
const linkedRoutes = {
  [`GET ${project}/api-keys?reveal=true`]: {
    required: true,
    body: [
      {
        name: "anon",
        id: "publishable-id",
        type: "publishable",
        api_key: "publishable-key",
        description: null,
      },
    ],
  },
  [`GET ${project}`]: {
    required: true,
    body: {
      id: ref,
      ref,
      organization_id: "org-id",
      organization_slug: "org",
      name: "Inventory",
      region: "us-east-1",
      created_at: "2026-03-13T12:00:00.000Z",
      status: "ACTIVE_HEALTHY",
      database: {
        host: "db.example.invalid",
        version: "17.6.1.200",
        postgres_engine: "17",
        release_channel: "ga",
      },
    },
  },
};
const cases: ScenarioCase[] = [];
for (const stack of [false, true]) {
  const backend = stack ? "stack" : "legacy";
  for (const flag of ["env", "table"] as const) {
    cases.push({
      name: `${backend}/linked/${flag}`,
      format: "stream-json",
      args: ["--output-format", "stream-json", "-o", flag],
      stack,
      files: linkedFiles,
      routes: flag === "env" ? linkedRoutes : {},
      exitCode: 1,
    });
  }
  for (const format of ["json", "stream-json"] as const) {
    for (const flag of [
      undefined,
      "pretty",
      "json",
      "toml",
      "yaml",
      "env",
      "table",
      "csv",
    ] as const) {
      const raw = flag === "json" || flag === "yaml" || flag === "toml";
      cases.push({
        name: `${backend}/${flag ?? "default"}/${format}`,
        format: raw ? flag : format,
        args: ["--output-format", format, ...(flag ? ["-o", flag] : [])],
        stack,
        files,
        withoutAccessToken: true,
        routes: {},
        exitCode: flag === "env" || flag === "table" || flag === "csv" ? 1 : 0,
      });
    }
  }
  cases.push({
    name: `${backend}/table`,
    format: "text",
    args: ["--output-format", "text"],
    stack,
    files,
    routes: {},
    exitCode: 0,
    withoutAccessToken: true,
  });
}
export const servicesInventory: Scenario = {
  name: "services-inventory",
  argv: ["services", "--workdir", "<workdir>"],
  cases,
};
