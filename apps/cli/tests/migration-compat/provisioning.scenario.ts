import type { Scenario, ScenarioCase } from "./scenario.ts";

const projectArgs = [
  "demo",
  "--org-id",
  "acme",
  "--db-password",
  "fixture-password",
  "--region",
  "us-east-1",
];
const org = { id: "fixture-org", slug: "acme", name: "Acme" };
const project = {
  id: "abcdefghijklmnopqrst",
  organization_id: org.id,
  organization_slug: org.slug,
  name: "demo",
  region: "us-east-1",
  extra: "preserved",
};

function provisioning(family: "orgs" | "projects"): Scenario {
  const isProject = family === "projects";
  const args = isProject ? projectArgs : ["Acme"];
  const route = `POST /v1/${isProject ? "projects" : "organizations"}`;
  const success = {
    ...(isProject
      ? {
          [`GET /v1/projects/${project.id}`]: {
            required: true,
            body: {
              ...project,
              ref: project.id,
              created_at: "2026-01-01T00:00:00Z",
              status: "ACTIVE_HEALTHY",
              database: {
                host: "fixture.invalid",
                version: "17",
                postgres_engine: "17",
                release_channel: "ga",
              },
            },
          },
        }
      : {}),
    [route]: { status: 201, body: isProject ? project : org, required: true },
  };
  const cases: ScenarioCase[] = [];
  const denied = { [route]: { required: true, status: 403, body: { message: "Forbidden" } } };
  for (const format of ["json", "stream-json"] as const) {
    const machine = ["--output-format", format];
    cases.push(
      {
        name: `success/${format}`,
        format,
        args: [...args, "--yes", ...machine],
        exitCode: 0,
        routes: success,
      },
      {
        name: `mixed/yaml-${format}`,
        format: "yaml",
        args: [...args, "--yes", "-o", "yaml", ...machine],
        exitCode: 0,
        routes: success,
      },
      { name: `consent/${format}`, format, args: [...args, ...machine], exitCode: 1, routes: {} },
      {
        name: `denied/${format}`,
        format,
        args: [...args, "--yes", ...machine],
        exitCode: 1,
        routes: denied,
      },
    );
    if (isProject)
      cases.push(
        {
          name: `agent/${format}`,
          format,
          args: [...args, "--yes", "--agent", "yes", ...machine],
          exitCode: 0,
          routes: success,
        },
        { name: `missing/${format}`, format, args: machine, exitCode: 1, routes: {} },
        {
          name: `malformed/${format}`,
          format,
          args: [...args, "--yes", ...machine],
          exitCode: 0,
          routes: { [route]: { raw: true, body: "{", status: 201, required: true } },
        },
      );
  }
  for (const [name, format, override] of [
    ["text", "text", []],
    ["legacy-json", "text", ["-o", "json"]],
    ["pretty", "text", ["-o", "pretty"]],
    ["yaml-json", "json", ["-o", "yaml", "--output-format", "json"]],
    ["yaml-stream", "stream-json", ["-o", "yaml", "--output-format", "stream-json"]],
  ] as const) {
    cases.push({
      name: `denied/${name}`,
      format,
      args: [...args, "--yes", ...override],
      exitCode: 1,
      routes: denied,
    });
  }
  for (const legacy of ["pretty", "json", "yaml", "toml", "env"] as const) {
    cases.push({
      name: `legacy/${legacy}`,
      format: "text",
      args: [...args, "--yes", "-o", legacy],
      exitCode: 0,
      routes: success,
    });
  }
  cases.push({
    name: "mixed/pretty-stream",
    format: "stream-json",
    args: [...args, "--yes", "-o", "pretty", "--output-format", "stream-json"],
    exitCode: 0,
    routes: success,
  });
  return { name: `${family}-create`, argv: [family, "create"], cases };
}

export const orgsCreate = provisioning("orgs");
export const projectsCreate = provisioning("projects");
