import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const branchRef = "branchprojectrefabcd";
const project = {
  id: ref,
  ref,
  name: "Fixture",
  organization_id: "org_123",
  organization_slug: "acme",
  status: "ACTIVE_HEALTHY",
  region: "us-east-1",
  created_at: "2026-01-01T00:00:00Z",
  database: {
    host: "db.example.invalid",
    version: "15.1.0.117",
    postgres_engine: "15",
    release_channel: "ga",
  },
};
const getProject = `GET /v1/projects/${ref}`;
export const link: Scenario = {
  name: "link",
  argv: ["link", "--workdir", "<workdir>", "--output-format", "<format>", "--skip-pooler"],
  cases: (["json", "stream-json"] as const).flatMap((format): ScenarioCase[] => [
    {
      name: `${format}-project`,
      format,
      args: ["--project-ref", ref],
      exitCode: 0,
      routes: {
        [getProject]: { body: project, required: true },
        [`${getProject}/api-keys?reveal=true`]: {
          status: 403,
          body: { message: "Forbidden" },
          required: true,
        },
        [`${getProject}/config/storage`]: { body: { migrationVersion: "2026-01-01-000000" } },
      },
    },
    {
      name: `${format}-stack`,
      format,
      stack: true,
      files: { "supabase/config.toml": 'project_id = "fixture"\n' },
      args: ["--project-ref", ref],
      exitCode: 0,
      routes: {
        [getProject]: { body: project },
        [`${getProject}/api-keys?reveal=true`]: { status: 403, body: { message: "Forbidden" } },
      },
    },
    {
      name: `${format}-branch`,
      format,
      args: ["feature-branch"],
      files: { "supabase/.temp/project-ref": ref },
      exitCode: 0,
      routes: {
        [`${getProject}/branches`]: {
          required: true,
          body: [
            {
              id: "11111111-2222-4333-8444-555555555555",
              name: "feature-branch",
              project_ref: branchRef,
              parent_project_ref: ref,
              region: "us-east-1",
              is_default: false,
              persistent: false,
              status: "MIGRATIONS_PASSED",
              created_at: "2026-05-27T01:02:03Z",
              updated_at: "2026-05-27T01:02:04Z",
              with_data: true,
            },
          ],
        },
        [`GET /v1/projects/${branchRef}`]: {
          status: 404,
          body: { message: "Not Found" },
          required: true,
        },
        [`GET /v1/projects/${branchRef}/api-keys?reveal=true`]: {
          status: 403,
          body: { message: "Forbidden" },
          required: true,
        },
        [`GET /v1/projects/${branchRef}/config/storage`]: {
          body: { migrationVersion: "2026-01-01-000000" },
          required: true,
        },
      },
    },
    {
      name: `${format}-unauthorized`,
      format,
      args: ["--project-ref", ref],
      exitCode: 1,
      routes: { [getProject]: { status: 401, body: { message: "Unauthorized" }, required: true } },
    },
  ]),
};
