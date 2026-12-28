import type { Scenario, ScenarioCase } from "./scenario.ts";

const formats = ["json", "stream-json"] as const;

export const testNew: Scenario = {
  name: "test-new",
  argv: ["test", "new", "--workdir", "<workdir>", "--output-format", "<format>"],
  cases: formats.flatMap((format): ScenarioCase[] => [
    { name: `${format}/default`, format, args: ["compat"], exitCode: 0, routes: {} },
    {
      name: `${format}/nested`,
      format,
      args: ["nested/compat", "-t", "pgtap"],
      exitCode: 0,
      routes: {},
    },
    { name: `${format}/invalid`, format, args: ["../escape"], exitCode: 1, routes: {} },
    {
      name: `${format}/exists`,
      format,
      args: ["compat"],
      files: { "supabase/tests/compat_test.sql": "keep" },
      exitCode: 1,
      routes: {},
    },
  ]),
};

export const inspectReport: Scenario = {
  name: "inspect-report",
  argv: [
    "inspect",
    "report",
    "--agent=no",
    "--output-dir",
    "<workdir>",
    "--output-format",
    "<format>",
  ],
  cases: formats.flatMap((format): ScenarioCase[] => [
    {
      name: `${format}/success`,
      format,
      args: ["<pg>"],
      exitCode: 0,
      routes: {},
      pg: { type: "empty" },
      normalizeStdout: (stdout, workdir, path) => {
        const prefix = JSON.stringify(workdir + path.sep).slice(1, -1);
        const date = stdout.split(prefix)[1]?.match(/^\d{4}-\d{2}-\d{2}/)?.[0];
        if (!date)
          throw new Error("Expected a dated report directory under the requested output directory");
        return stdout.replaceAll(prefix + date, "<workdir>/<date>");
      },
    },
    {
      name: `${format}/query-error`,
      format,
      args: ["<pg>"],
      exitCode: 1,
      routes: {},
      pg: { type: "error", error: { code: "42501", message: "fixture query denied" } },
    },
    { name: `${format}/unlinked`, format, args: ["--remote"], exitCode: 1, routes: {} },
  ]),
};
