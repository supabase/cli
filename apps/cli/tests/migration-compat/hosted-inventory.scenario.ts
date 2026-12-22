import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `GET /v1/projects/${ref}`;
const branch = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "fixture",
  project_ref: "aaaaaaaaaaaaaaaaaaaa",
  parent_project_ref: ref,
  region: "us-east-1",
  is_default: false,
  git_branch: "fixture",
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: true,
};
const fn = {
  id: branch.id,
  slug: "hello",
  name: "Hello",
  status: "ACTIVE",
  version: 2,
  created_at: 1687423025152,
  updated_at: 1687423025152,
  verify_jwt: true,
  import_map: false,
};
const backup = {
  region: "us-east-1",
  walg_enabled: true,
  pitr_enabled: true,
  backups: [],
  physical_backup_data: {},
};
const inventories = [
  { command: "branches", endpoint: "branches", rows: [branch], empty: [] },
  { command: "functions", endpoint: "functions", rows: [fn], empty: null },
  {
    command: "secrets",
    endpoint: "secrets",
    rows: [
      { name: "Z", value: "digest-z" },
      { name: "A", value: "digest-a" },
    ],
    empty: [],
  },
  {
    command: "backups",
    endpoint: "database/backups",
    rows: {
      ...backup,
      backups: [
        {
          id: 1,
          is_physical_backup: true,
          status: "COMPLETED",
          inserted_at: "2026-02-08T16:44:07Z",
        },
      ],
    },
    empty: backup,
  },
];

export const hostedInventory: Scenario = {
  name: "hosted-inventory",
  argv: [],
  cases: inventories.flatMap(({ command, endpoint, rows, empty }) => {
    const route = `${project}/${endpoint}`;
    const args = [command, "list", `--remote=${ref}`];
    const routes = (body: unknown, status = 200) => ({
      [route]: { body, status, required: true },
      [project]: { body: { ref, id: ref, name: "Fixture" } },
    });
    const cases: ScenarioCase[] = [];
    for (const format of ["json", "stream-json"] as const) {
      for (const [label, body] of [
        ["populated", rows],
        ["empty", empty],
      ] as const)
        cases.push({
          name: `${command}/${label}/${format}`,
          format,
          args: [...args, "--output-format", format],
          exitCode: 0,
          routes: routes(body),
        });
      cases.push({
        name: `${command}/denied/${format}`,
        format,
        args: [...args, "--output-format", format],
        exitCode: 1,
        routes: routes({ message: "Forbidden" }, 403),
      });
      if (command !== "backups")
        cases.push({
          name: `${command}/env/${format}`,
          format,
          args: [...args, "--output-format", format, "-o", "env"],
          exitCode: 1,
          routes: routes(rows),
        });
    }
    if (command === "branches")
      cases.push({
        name: "branches/denied/yaml-stream-json",
        format: "stream-json",
        args: [...args, "-o", "yaml", "--output-format", "stream-json"],
        exitCode: 1,
        routes: routes({ message: "Forbidden" }, 403),
      });
    for (const format of ["json", "yaml", "toml"] as const)
      for (const [label, body] of [
        ["populated", rows],
        ["empty", empty],
      ] as const)
        cases.push({
          name: `${command}/raw/${label}/${format}`,
          format,
          args: [...args, "--output-format", "stream-json", "-o", format],
          exitCode: 0,
          routes: routes(body),
        });
    return cases;
  }),
};
