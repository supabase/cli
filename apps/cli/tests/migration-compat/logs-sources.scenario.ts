import type { Scenario, ScenarioCase } from "./scenario.ts";

const remote = "--remote=abcdefghijklmnopqrst";
export const logsSources: Scenario = {
  name: "logs-sources",
  argv: ["logs", "sources", "--output-format", "<format>"],
  cases: (["json", "stream-json"] as const).flatMap((format) => {
    const entry = (name: string, args: readonly string[], exitCode = 0): ScenarioCase => ({
      name: `${name}/${format}`,
      format,
      args,
      exitCode,
      routes: {},
    });
    return [
      entry("catalog", [remote]),
      entry("detail", [remote, "--service", "postgres"]),
      entry("unknown", [remote, "--service", "missing"], 1),
      entry("remote-stack", [remote, "--stack", "fixture"], 1),
      entry("local-disabled", [], 1),
      entry("legacy-output", [remote, "-o", "json"], 1),
    ];
  }),
};
