import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `GET /v1/projects/${ref}`;
const remote = `--remote=${ref}`;
const cache = { [project]: { status: 404, body: { message: "Not Found" } } };
const keys = (reveal: boolean) => [
  { name: "default", type: "publishable", api_key: "fixture-public" },
  { name: "backend", type: "secret", api_key: reveal ? "fixture-revealed" : null },
  { name: "absent" },
];
const routes = (reveal: boolean, body: unknown = keys(reveal), status = 200) => ({
  ...cache,
  [`${project}/api-keys${reveal ? "?reveal=true" : ""}`]: { required: true, body, status },
});
export const projectsApiKeys: Scenario = {
  name: "projects-api-keys",
  argv: ["projects", "api-keys"],
  cases: [
    { name: "text/default", format: "text", args: [remote], routes: routes(false), exitCode: 0 },
    ...(["json", "stream-json"] as const).flatMap((format): ScenarioCase[] => [
      ...[false, true].map((reveal) => ({
        name: `${format}/${reveal ? "revealed" : "masked"}`,
        format,
        args: [remote, "--output-format", format, ...(reveal ? ["--reveal"] : [])],
        routes: routes(reveal),
        exitCode: 0,
      })),
      {
        name: `${format}/denied-plain`,
        format,
        args: [remote, "--output-format", format],
        routes: routes(false, { message: "Forbidden" }, 403),
        exitCode: 1,
      },
      {
        name: `${format}/denied`,
        format,
        args: [remote, "--output-format", format, "-o", "yaml"],
        routes: routes(false, { message: "Forbidden" }, 403),
        exitCode: 1,
      },
      {
        name: `${format}/unlinked`,
        format,
        args: ["--output-format", format],
        routes: {},
        exitCode: 1,
      },
    ]),
    ...(["env", "toml", "yaml", "json"] as const).map((format): ScenarioCase => ({
      name: `raw/${format}`,
      format,
      args: [remote, "--output-format", "stream-json", "-o", format, "--reveal"],
      routes: routes(true),
      exitCode: 0,
    })),
    {
      name: "linked/empty",
      format: "stream-json",
      args: ["--remote", "--output-format", "stream-json", "-o", "pretty"],
      files: { "supabase/.temp/project-ref": ref },
      routes: routes(false, []),
      exitCode: 0,
    },
    {
      name: "alias",
      format: "json",
      args: ["--project-ref", ref, "--output-format", "json"],
      routes: routes(false),
      exitCode: 0,
    },
    {
      name: "conflict",
      format: "json",
      args: [remote, "--project-ref", ref, "--output-format", "json"],
      routes: {},
      exitCode: 1,
    },
    {
      name: "invalid-output",
      format: "json",
      args: [remote, "-o", "csv", "--output-format", "json"],
      routes: {},
      exitCode: 1,
    },
  ],
};
