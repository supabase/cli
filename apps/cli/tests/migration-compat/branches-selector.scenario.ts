import type { Scenario, ScenarioCase } from "./scenario.ts";

const parent = "bbbbbbbbbbbbbbbbbbbb";
const ref = "cccccccccccccccccccc";
const branch = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "renamed",
  project_ref: ref,
  parent_project_ref: parent,
  region: "us-east-1",
  is_default: false,
  persistent: true,
  status: "MIGRATIONS_PASSED",
  created_at: "2026-05-27T01:02:03Z",
  updated_at: "2026-05-27T01:02:04Z",
  with_data: false,
};
const project = {
  id: parent,
  ref: parent,
  organization_id: "org-123",
  organization_slug: "acme",
  name: "alpha",
  region: "us-east-1",
  created_at: branch.created_at,
  status: "ACTIVE_HEALTHY",
  database: {
    host: "db.alpha.supabase.co",
    version: "15.1",
    postgres_engine: "15",
    release_channel: "ga",
  },
};

function selectorCase(
  command: "update" | "pause" | "unpause",
  mode: "json" | "stream-json" | undefined,
  status: number,
  legacy?: "json" | "yaml" | "toml" | "env" | "pretty",
): ScenarioCase {
  const update = command === "update";
  const mutation = update
    ? `PATCH /v1/branches/${ref}`
    : `POST /v1/projects/${ref}/${command === "pause" ? "pause" : "restore"}`;
  return {
    name: `${command}/${mode ?? "default"}/${status}/${legacy ?? "plain"}`,
    format:
      status === 200 && !update
        ? "text"
        : status === 200 && legacy && legacy !== "pretty"
          ? legacy
          : (mode ?? "text"),
    args: [
      command,
      ref,
      `--remote=${parent}`,
      "--yes",
      ...(update ? ["--name", "renamed"] : []),
      ...(mode ? ["--output-format", mode] : []),
      ...(legacy ? ["-o", legacy] : []),
    ],
    exitCode: status === 200 ? 0 : 1,
    routes: {
      [`GET /v1/projects/${parent}`]: { body: project },
      [mutation]: { required: true, status, body: status === 200 && update ? branch : {} },
    },
  };
}
export const branchesSelector = {
  name: "branches-selector",
  argv: ["branches"],
  cases: (["json", "stream-json"] as const).flatMap((mode) => [
    ...(["update", "pause", "unpause"] as const).flatMap((command) => [
      selectorCase(command, mode, 200),
      selectorCase(command, mode, 403),
    ]),
    ...(["json", "yaml", "toml", "env", "pretty"] as const).map((flag) =>
      selectorCase("update", mode, 200, flag),
    ),
    selectorCase("update", mode, 403, "yaml"),
    selectorCase("pause", mode, 200, "yaml"),
    selectorCase("unpause", mode, 200, "yaml"),
  ]),
} satisfies Scenario;

export const branchesUpdateStandalone = {
  name: "branches-update-standalone",
  argv: ["branches"],
  cases: [selectorCase("update", undefined, 200), selectorCase("update", undefined, 200, "json")],
} satisfies Scenario;

export const branchesSelectorFailures = {
  name: "branches-selector-failures",
  argv: ["branches"],
  cases: (["json", "stream-json"] as const).flatMap((mode) =>
    (["update", "pause", "unpause"] as const).flatMap((command) =>
      (["json", "yaml", "toml", "env", "pretty"] as const)
        .filter((flag) => command !== "update" || flag !== "yaml")
        .map((flag) => selectorCase(command, mode, 403, flag)),
    ),
  ),
} satisfies Scenario;
