import type { Scenario, ScenarioCase } from "./scenario.ts";

const formats = ["json", "stream-json"] as const;
const cases = (variants: readonly Omit<ScenarioCase, "format">[]) =>
  formats.flatMap((format) =>
    variants.map((test) => ({ ...test, format, name: `${format}-${test.name}` })),
  );
const ref = "abcdefghijklmnopqrst";
export const unlink: Scenario = {
  name: "unlink",
  argv: ["unlink", "--workdir", "<workdir>", "--output-format", "<format>"],
  cases: cases([
    {
      name: "legacy",
      files: { "supabase/.temp/project-ref": ref },
      withoutAccessToken: true,
      routes: {},
      exitCode: 0,
    },
    { name: "missing", withoutAccessToken: true, routes: {}, exitCode: 1 },
    {
      name: "unreadable-stack-link",
      stack: true,
      files: { "supabase/.link.json": "{" },
      withoutAccessToken: true,
      routes: {},
      exitCode: 0,
    },
  ]),
};
export const logout: Scenario = {
  name: "logout",
  argv: ["logout", "--output-format", "<format>"],
  cases: cases([
    {
      name: "fallback-removed-already-logged-out",
      args: ["--yes"],
      files: { "access-token": `sbp_${"b".repeat(40)}` },
      removedFiles: ["access-token"],
      withoutAccessToken: true,
      routes: {},
      exitCode: 0,
    },
    { name: "no-token", args: ["--yes"], withoutAccessToken: true, routes: {}, exitCode: 0 },
    { name: "confirm", withoutAccessToken: true, routes: {}, exitCode: 1 },
  ]),
};
export const login: Scenario = {
  name: "login",
  argv: ["login", "--output-format", "<format>"],
  cases: cases([
    {
      name: "profile-write-failure",
      jsonSequence: true,
      normalizeStdout: (stdout, workdir, path) =>
        stdout.replaceAll(path.join(workdir, "profile"), "<home>/profile"),
      files: { "profile/fixture": "" },
      routes: {
        "GET /v1/profile": {
          body: {
            gotrue_id: "5a5c1690-8f6f-4b95-b76c-97b80a8868fc",
            primary_email: "person@example.com",
            username: "person",
          },
        },
      },
      exitCode: 1,
    },
    {
      name: "env-token",
      routes: {
        "GET /v1/profile": {
          body: {
            gotrue_id: "5a5c1690-8f6f-4b95-b76c-97b80a8868fc",
            primary_email: "person@example.com",
            username: "person",
          },
        },
      },
      exitCode: 0,
    },
    { name: "missing", withoutAccessToken: true, routes: {}, exitCode: 1 },
    { name: "invalid-flag", args: ["--token", "invalid"], routes: {}, exitCode: 1 },
  ]),
};
