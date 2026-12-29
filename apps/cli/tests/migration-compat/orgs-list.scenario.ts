import type { Scenario } from "./scenario.ts";

const route = "GET /v1/organizations";
const rows = [{ id: "fixture-org", slug: "fixture-org", name: "Fixture Org" }];
const success = { [route]: { body: rows, required: true } };

export const orgsList: Scenario = {
  name: "orgs-list",
  argv: ["orgs", "list", "--output-format", "<format>"],
  cases: (["json", "stream-json"] as const).flatMap((format) => [
    { name: `populated/${format}`, format, exitCode: 0, routes: success },
    {
      name: `empty/${format}`,
      format,
      exitCode: 0,
      routes: { [route]: { body: [], required: true } },
    },
    {
      name: `denied/${format}`,
      format,
      exitCode: 1,
      routes: { [route]: { body: { message: "Forbidden" }, status: 403, required: true } },
    },
    { name: `env/${format}`, format, args: ["-o", "env"], exitCode: 1, routes: success },
  ]),
};

export const orgsListRaw: Scenario = {
  name: "orgs-list-raw",
  argv: ["orgs", "list", "--output-format", "stream-json", "-o", "<format>"],
  cases: (["json", "toml", "yaml"] as const).flatMap((format) => [
    { name: `populated/${format}`, format, exitCode: 0, routes: success },
    {
      name: `empty/${format}`,
      format,
      exitCode: 0,
      routes: { [route]: { body: [], required: true } },
    },
  ]),
};
