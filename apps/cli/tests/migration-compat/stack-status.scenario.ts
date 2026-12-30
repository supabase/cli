import type { Scenario, ScenarioCase } from "./scenario.ts";

const cases: ScenarioCase[] = [];
for (const format of ["json", "stream-json"] as const) {
  for (const alias of [false, true]) {
    for (const env of [false, true]) {
      cases.push({
        name: `${alias ? "alias" : "stack"}-${env ? "env" : "status"}-${format}`,
        args: [
          ...(alias ? [] : ["stack"]),
          "status",
          ...(env ? ["--env"] : []),
          "--output-format",
          format,
        ],
        format,
        stack: true,
        runningStack: true,
        files: { "supabase/config.toml": 'project_id = "lifecycle"\n' },
        routes: {},
        exitCode: 0,
      });
    }
  }
}

export const stackStatus: Scenario = {
  name: "stack-status",
  argv: ["--workdir", "<workdir>"],
  cases,
};
