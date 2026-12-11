import type { Scenario, ScenarioCase } from "./scenario.ts";

const profile = {
  gotrue_id: "5a5c1690-8f6f-4b95-b76c-97b80a8868fc",
  primary_email: "person@example.com",
  username: "person",
};

export const whoami: Scenario = {
  name: "whoami",
  argv: ["whoami", "--output-format", "<format>"],
  cases: (["json", "stream-json"] as const).flatMap((format): ScenarioCase[] => [
    { name: `${format}-legacy-output`, format, args: ["-o", "csv"], routes: {}, exitCode: 1 },
    {
      name: `${format}-missing-token-with-output`,
      format,
      withoutAccessToken: true,
      args: ["-o", "csv"],
      routes: {},
      exitCode: 1,
    },
    {
      name: `${format}-profile`,
      format,
      exitCode: 0,
      routes: { "GET /v1/profile": { required: true, body: profile } },
    },
    {
      name: `${format}-unauthorized`,
      format,
      exitCode: 1,
      routes: {
        "GET /v1/profile": { required: true, status: 401, body: { message: "Unauthorized" } },
      },
    },
  ]),
};
