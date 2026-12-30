import type { Scenario, ScenarioCase } from "./scenario.ts";

const files = { "supabase/config.toml": 'project_id = "lifecycle"\n' };
const invalid = { "supabase/config.toml": "project_id = [\n" };
const cases: ScenarioCase[] = [];
for (const format of ["json", "stream-json"] as const) {
  const add = (
    name: string,
    args: string[],
    exitCode: number,
    options: Partial<ScenarioCase> = {},
  ) =>
    cases.push({
      name: `${name}-${format}`,
      args: [...args, "--output-format", format],
      format,
      files,
      routes: {},
      exitCode,
      ...options,
    });
  for (const command of ["status", "start", "stop", "db start"]) {
    add(command, command.split(" "), 0, { runningDatabase: true });
  }
  add("stop-invalid", ["stop", "--all", "--project-id", "lifecycle"], 1, { runningDatabase: true });
  add("override", ["status", "--override-name", "bad"], 1);
  add("start-invalid", ["start"], 1, { files: invalid });
  add("seed", ["seed", "buckets", "--local"], 0, { localStorage: true });
  add("seed-invalid", ["seed", "buckets", "--local"], 1, {
    files: invalid,
    localStorage: true,
    normalizeStdout: (stdout, workdir) =>
      stdout
        .replaceAll(workdir, "<workdir>")
        .replaceAll(workdir.replace(/^\/private\//u, "/"), "<workdir>"),
  });
  add("backup", ["db", "start", "--from-backup", "backup"], 1, { stack: true });
  for (const prefix of [[], ["stack"]]) {
    const label = prefix.length ? "stack" : "alias";
    add(`${label}-stop`, [...prefix, "stop"], 0, { stack: true });
    add(`${label}-status`, [...prefix, "status"], 1, { stack: true });
    add(`${label}-env`, [...prefix, "status", "--env"], 1, { stack: true });
    add(`${label}-start`, [...prefix, "start"], 1, { stack: true, files: invalid });
  }
}
for (const format of ["env", "json", "yaml", "toml"] as const) {
  cases.push({
    name: `status-o-${format}`,
    args: ["status", "-o", format, "--override-name", "db.url=LOCAL_URL"],
    format,
    files,
    routes: {},
    exitCode: 0,
    runningDatabase: true,
  });
}
for (const command of ["start", "stop", "status", "db start", "seed buckets"]) {
  const seed = command === "seed buckets";
  const args = seed ? ["seed", "buckets", "--local"] : command.split(" ");
  const fixture = seed ? { localStorage: true } : { runningDatabase: true };
  const base = { files, routes: {}, exitCode: 0, ...fixture };
  cases.push({ ...base, name: `${command}-text`, args, format: "text" });
  if (command !== "status") {
    cases.push({
      ...base,
      name: `${command}-legacy`,
      args: [...args, "-o", "json"],
      format: "text",
    });
  }
}
for (const format of ["json", "stream-json"]) {
  cases.push({
    name: `status-mixed-${format}`,
    args: ["status", "-o", "env", "--output-format", format],
    format: "env",
    files,
    routes: {},
    exitCode: 0,
    runningDatabase: true,
  });
}
cases.push({
  name: "stack-stop-text",
  args: ["stack", "stop"],
  format: "text",
  files,
  routes: {},
  exitCode: 0,
  stack: true,
});
export const localLifecycle: Scenario = {
  name: "local-lifecycle",
  argv: ["--workdir", "<workdir>"],
  cases,
};
