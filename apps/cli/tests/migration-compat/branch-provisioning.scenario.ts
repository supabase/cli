import type { Scenario, ScenarioCase } from "./scenario.ts";

const parent = "abcdefghijklmnopqrst";
const created = {
  id: "11111111-2222-4333-8444-555555555555",
  name: "feat-x",
  project_ref: "aaaaaaaaaaaaaaaaaaaa",
  parent_project_ref: parent,
  region: "us-east-1",
  is_default: false,
  persistent: false,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: false,
};
const project = {
  id: parent,
  ref: parent,
  organization_id: "org",
  organization_slug: "acme",
  name: "alpha",
  region: "us-east-1",
  created_at: created.created_at,
  status: "ACTIVE_HEALTHY",
  database: { host: "h", version: "15", postgres_engine: "15", release_channel: "ga" },
};
function cases(command: "create" | "disable"): ScenarioCase[] {
  const create = command === "create";
  const route = `${create ? "POST" : "DELETE"} /v1/projects/${parent}/branches`;
  const lookup = { [`GET /v1/projects/${parent}`]: { body: project } };
  const success = {
    ...lookup,
    [route]: {
      required: true,
      status: create ? 201 : 200,
      body: create ? created : { message: "ok" },
    },
  };
  const denied = {
    ...lookup,
    [route]: { required: true, status: 403, body: { message: "Forbidden" } },
  };
  const args = [command, ...(create ? ["feat-x"] : []), `--remote=${parent}`];
  const result: ScenarioCase[] = [];
  for (const format of ["json", "stream-json"] as const) {
    const machine = ["--output-format", format];
    result.push(
      {
        name: `${command}/success/${format}`,
        format,
        args: [...args, "--yes", ...machine],
        exitCode: 0,
        routes: success,
      },
      {
        name: `${command}/consent/${format}`,
        format,
        args: [...args, ...machine],
        exitCode: 1,
        routes: lookup,
      },
      {
        name: `${command}/denied/${format}`,
        format,
        args: [...args, "--yes", ...machine],
        exitCode: 1,
        routes: denied,
      },
      {
        name: `${command}/pretty-denied/${format}`,
        format,
        args: [...args, "--yes", "-o", "pretty", ...machine],
        exitCode: 1,
        routes: denied,
      },
      {
        name: `${command}/mixed-denied/${format}`,
        format,
        args: [...args, "--yes", "-o", "yaml", ...machine],
        exitCode: 1,
        routes: denied,
      },
      {
        name: `${command}/mixed/${format}`,
        format: "text",
        args: [...args, "--yes", "-o", "yaml", ...machine],
        exitCode: 0,
        routes: success,
      },
    );
  }
  for (const legacy of ["pretty", "json", "yaml", "toml", "env"])
    result.push({
      name: `${command}/legacy/${legacy}`,
      format: "text",
      args: [...args, "--yes", "-o", legacy],
      exitCode: 0,
      routes: success,
    });
  result.push(
    {
      name: `${command}/success/text`,
      format: "text",
      args: [...args, "--yes"],
      exitCode: 0,
      routes: success,
    },
    {
      name: `${command}/denied/text`,
      format: "text",
      args: [...args, "--yes"],
      exitCode: 1,
      routes: denied,
    },
    {
      name: `${command}/denied/legacy-yaml`,
      format: "text",
      args: [...args, "--yes", "-o", "yaml"],
      exitCode: 1,
      routes: denied,
    },
    {
      name: `${command}/invalid-output`,
      format: "json",
      args: [...args, "-o", "csv", "--output-format", "json"],
      exitCode: 1,
      routes: {},
    },
    {
      name: `${command}/pretty-stream`,
      format: "stream-json",
      args: [...args, "--yes", "-o", "pretty", "--output-format", "stream-json"],
      exitCode: 0,
      routes: success,
    },
    {
      name: `${command}/agent`,
      format: "json",
      args: [...args, "--yes", "--agent", "yes"],
      exitCode: 0,
      routes: success,
    },
  );
  return result;
}
export const branchProvisioning = {
  name: "branch-provisioning",
  argv: ["branches"],
  cases: [...cases("create"), ...cases("disable")],
} satisfies Scenario;
