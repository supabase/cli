import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `GET /v1/projects/${ref}`;
const remote = `--remote=${ref}`;
const fn = {
  id: "11111111-2222-4333-8444-555555555555",
  slug: "hello",
  name: "Hello",
  status: "ACTIVE",
  version: 2,
  created_at: 1687423025152,
  updated_at: 1687423025152,
  verify_jwt: true,
  import_map: false,
};
const functionCase = (
  name: string,
  format: ScenarioCase["format"],
  args: readonly string[],
  route: ScenarioCase["routes"][string],
  exitCode = 0,
): ScenarioCase => ({
  name: `functions/${name}/${format}`,
  format,
  args: ["functions", "list", remote, ...args],
  exitCode,
  routes: {
    [`${project}/functions`]: { ...route, required: true },
    [project]: { body: { ref, id: ref, name: "Fixture" } },
  },
});

export const inventoryVariants: Scenario = {
  name: "inventory-variants",
  argv: [],
  cases: [
    ...(["json", "stream-json"] as const).flatMap((format): ScenarioCase[] => {
      const output = ["--output-format", format];
      return [
        functionCase("empty-array", format, output, { body: [] }),
        functionCase("non-json", format, output, { body: "not JSON", raw: true }, 1),
        functionCase(
          "malformed-json",
          format,
          output,
          { body: "[", raw: true, contentType: "application/json" },
          1,
        ),
        {
          name: `projects/denied/${format}`,
          format,
          args: ["projects", "list", "--agent=no", ...output],
          exitCode: 1,
          routes: {
            "GET /v1/projects": { body: { message: "Forbidden" }, status: 403, required: true },
          },
        },
        {
          name: `projects/env/${format}`,
          format,
          args: ["projects", "list", "--agent=no", ...output, "-o", "env"],
          exitCode: 1,
          routes: { "GET /v1/projects": { body: [], required: true } },
        },
      ];
    }),
    functionCase("pretty", "text", ["--output-format", "stream-json", "-o", "pretty"], {
      body: [fn],
    }),
    ...(["json", "yaml", "toml"] as const).map((format) =>
      functionCase("raw-empty-array", format, ["--output-format", "stream-json", "-o", format], {
        body: [],
      }),
    ),
    ...(["json", "yaml"] as const).map((format): ScenarioCase => ({
      name: `projects/raw-empty/${format}`,
      format,
      args: ["projects", "list", "--agent=no", "--output-format", "stream-json", "-o", format],
      exitCode: 0,
      routes: { "GET /v1/projects": { body: [], required: true } },
    })),
    {
      name: "backups/raw-env",
      format: "env",
      args: ["backups", "list", remote, "--output-format", "stream-json", "-o", "env"],
      exitCode: 0,
      routes: {
        [`${project}/database/backups`]: {
          body: {
            region: "us-east-1",
            walg_enabled: true,
            pitr_enabled: true,
            backups: [],
            physical_backup_data: { latest_physical_backup_date_unix: 1770569047 },
          },
          required: true,
        },
        [project]: { body: { ref, id: ref, name: "Fixture" } },
      },
    },
    ...(["json", "stream-json"] as const).flatMap((format): ScenarioCase[] => [
      {
        name: `logs/compute-enabled/${format}`,
        format,
        args: ["logs", "sources", remote, "--service", "compute", "--output-format", format],
        exitCode: 0,
        withoutAccessToken: true,
        files: { "supabase/config.toml": "[experimental.compute]\nenabled = true\n" },
        routes: {},
      },
      {
        name: `logs/compute-disabled/${format}`,
        format,
        args: ["logs", "sources", remote, "--service", "compute", "--output-format", format],
        exitCode: 1,
        withoutAccessToken: true,
        routes: {},
      },
      {
        name: `logs/alias-before-legacy-output/${format}`,
        format,
        args: ["logs", "sources", "--stack-id", "fixture", "-o", "json", "--output-format", format],
        exitCode: 1,
        withoutAccessToken: true,
        routes: {},
      },
    ]),
  ],
};
