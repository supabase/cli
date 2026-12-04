import type { Scenario, ScenarioCase } from "./scenario.ts";

const remote = "--remote=abcdefghijklmnopqrst";
const path = "/v1/projects/abcdefghijklmnopqrst/secrets";
const mutation = (method: string, status = 200) => ({
  [`${method} ${path}`]: { required: true, status, body: null },
});
const list = (names: string[], status = 200) => ({
  [`GET ${path}`]: {
    required: true,
    status,
    body: names.map((name) => ({ name, value: "digest" })),
  },
});

function scenario(command: string, rows: readonly Omit<ScenarioCase, "format">[]): Scenario {
  return {
    name: `secrets-${command}`,
    argv: ["secrets", command, "--output-format", "<format>"],
    cases: (["json", "stream-json"] as const).flatMap((format) =>
      rows.map((row) => ({
        ...row,
        format,
        name: `${format}/${row.name}`,
        routes: row.args?.includes(remote)
          ? { "GET /v1/projects/abcdefghijklmnopqrst": { status: 404, body: {} }, ...row.routes }
          : row.routes,
      })),
    ),
  };
}

export const secretsSet = scenario("set", [
  {
    name: "set",
    args: [remote, "--yes", "FOO=fixture", "SUPABASE_SKIP=fixture"],
    exitCode: 0,
    routes: mutation("POST", 201),
  },
  { name: "invalid-pair", args: [remote, "FOO"], exitCode: 1, routes: {} },
  { name: "no-consent", args: [remote, "FOO=fixture"], exitCode: 1, routes: {} },
  {
    name: "post-error",
    args: [remote, "--yes", "FOO=fixture"],
    exitCode: 1,
    routes: mutation("POST", 400),
  },
]);

export const secretsUnset = scenario("unset", [
  { name: "named", args: [remote, "--yes", "FOO", "BAR"], exitCode: 0, routes: mutation("DELETE") },
  {
    name: "all",
    args: [remote, "--yes", "--all"],
    exitCode: 0,
    routes: { ...list(["SUPABASE_SKIP", "FOO"]), ...mutation("DELETE") },
  },
  { name: "all-no-consent", args: [remote, "--all"], exitCode: 1, routes: list(["FOO"]) },
  { name: "preview", args: [remote, "--dry-run", "FOO"], exitCode: 0, routes: {} },
  { name: "all-preview", args: [remote, "--all", "--dry-run"], exitCode: 0, routes: list(["FOO"]) },
  { name: "empty", args: [remote, "--all"], exitCode: 0, routes: list([]) },
  {
    name: "empty-preview",
    args: [remote, "--all", "--dry-run"],
    exitCode: 0,
    routes: list(["SUPABASE_SKIP"]),
  },
  { name: "no-names", args: [], exitCode: 1, routes: {} },
  { name: "mixed", args: ["FOO", "--all"], exitCode: 1, routes: {} },
  { name: "list-error", args: [remote, "--all"], exitCode: 1, routes: list([], 400) },
  {
    name: "delete-error",
    args: [remote, "--yes", "FOO"],
    exitCode: 1,
    routes: mutation("DELETE", 400),
  },
]);
