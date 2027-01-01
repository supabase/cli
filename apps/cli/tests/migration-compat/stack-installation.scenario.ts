import type { Scenario, ScenarioCase } from "./scenario.ts";
import lock from "./services-inventory.lock.fixture.json" with { type: "json" };

const config = { "supabase/config.toml": 'project_id = "inventory"\n[db]\nmajor_version = 17\n' };
const files = { ...config, "supabase/supabase.lock": JSON.stringify(lock) };
// Switching back from an explicit revision to the default forces a local re-resolution.
const previous = structuredClone(lock);
const rest = previous.services.rest;
rest.specifier = `${rest.resolved.upstreamVersion}-r1`;
rest.resolved.revision = 1;
rest.resolved.image = rest.resolved.image.replace("-r0@", "-r1@");
const stale = { ...config, "supabase/supabase.lock": JSON.stringify(previous) };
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
    for (const [change, project] of [
      ["added", config],
      ["changed", stale],
    ] as const) {
      cases.push({
        ...common,
        name: `${command}/${change}/${format}`,
        files: project,
        cachedDockerImages: command === "install",
        args:
          command === "install"
            ? [command, "--runtime", "docker", ...flags]
            : [command, "rest", ...flags],
        exitCode: 0,
      });
    }
    cases.push({
      ...common,
      name: `${command}/legacy/${format}`,
      args: [command, "-o", "yaml", ...flags],
      exitCode: 1,
    });
  }
}
export const stackInstallation: Scenario = { name: "stack-installation", argv: ["stack"], cases };
