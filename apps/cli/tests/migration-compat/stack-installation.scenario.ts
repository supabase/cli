import type { Scenario, ScenarioCase } from "./scenario.ts";
import lock from "./services-inventory.lock.fixture.json" with { type: "json" };

const config = { "supabase/config.toml": 'project_id = "inventory"\n[db]\nmajor_version = 17\n' };
const files = { ...config, "supabase/supabase.lock": JSON.stringify(lock) };
const cases: ScenarioCase[] = [];
for (const format of ["json", "stream-json"] as const) {
  const common = { stack: true, format, routes: {} };
  const flags = ["--workdir", "<workdir>", "--output-format", format];
  cases.push(
    {
      ...common,
      name: `install/cached/${format}`,
      files,
      cachedDockerImages: true,
      args: ["install", "--runtime", "docker", "--frozen", ...flags],
      exitCode: 0,
    },
    {
      ...common,
      name: `install/missing-lock/${format}`,
      files: config,
      args: ["install", "--runtime", "native", "--frozen", ...flags],
      exitCode: 1,
    },
    {
      ...common,
      name: `update/service/${format}`,
      files,
      args: ["update", "rest", ...flags],
      exitCode: 0,
    },
    {
      ...common,
      name: `update/missing-config/${format}`,
      args: ["update", ...flags],
      exitCode: 1,
    },
  );
  for (const command of ["install", "update"]) {
    cases.push({
      ...common,
      name: `${command}/legacy/${format}`,
      args: [command, "-o", "yaml", ...flags],
      exitCode: 1,
    });
  }
}
export const stackInstallation: Scenario = { name: "stack-installation", argv: ["stack"], cases };
