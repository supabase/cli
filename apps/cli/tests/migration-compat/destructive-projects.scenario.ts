import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `/v1/projects/${ref}`;
const deleted = { id: 1, ref, name: "alpha beta" };

function destructiveScenario(restore: boolean): Scenario {
  const command = restore ? ["backups", "restore"] : ["projects", "delete"];
  const target = restore ? `--remote=${ref}` : ref;
  const route = restore ? `POST ${project}/database/backups/restore-pitr` : `DELETE ${project}`;
  const success = { required: true, status: restore ? 201 : 200, body: restore ? null : deleted };
  const successRoutes = (timestamp: number) => ({
    [route]: restore
      ? { ...success, expectedRequestJson: { recovery_time_target_unix: timestamp } }
      : success,
  });
  const cases: ScenarioCase[] = [];
  const denied = { [route]: { required: true, status: 403, body: { message: "denied" } } };
  for (const legacy of restore ? [undefined, "json", "yaml"] : [undefined, "yaml"]) {
    for (const timed of restore ? [false, true] : [false]) {
      cases.push({
        name: `default/${legacy ?? "unset"}${timed ? "/timestamp" : ""}`,
        format: restore && legacy === "json" ? "json" : "text",
        args: [
          target,
          "--yes",
          ...(legacy ? ["-o", legacy] : []),
          ...(timed ? ["-t", "1707407047"] : []),
        ],
        exitCode: 0,
        routes: successRoutes(timed ? 1_707_407_047 : 0),
      });
    }
  }
  cases.push({
    name: "default/denied",
    format: "text",
    args: [target, "--yes"],
    exitCode: 1,
    routes: denied,
  });
  if (restore) {
    cases.push({
      name: "default/denied/json",
      format: "text",
      args: [target, "--yes", "-o", "json"],
      exitCode: 1,
      routes: denied,
    });
  }
  for (const format of ["json", "stream-json"] as const) {
    const args = ["--output-format", format, target];
    cases.push(
      {
        name: `${format}/success`,
        format,
        args: [...args, "--yes"],
        exitCode: 0,
        routes: successRoutes(0),
      },
      { name: `${format}/consent`, format, args, exitCode: 1, routes: {} },
      {
        name: `${format}/missing`,
        format,
        args: ["--output-format", format],
        exitCode: 1,
        routes: {},
      },
      {
        name: `${format}/denied`,
        format,
        args: [...args, "--yes"],
        exitCode: 1,
        routes: denied,
      },
    );
    for (const legacy of ["pretty", "json", "yaml", "toml", "env"]) {
      cases.push({
        name: `${format}/${legacy}`,
        format: restore
          ? legacy === "json"
            ? "json"
            : "text"
          : legacy === "pretty"
            ? format
            : "text",
        args: [...args, "--yes", "-o", legacy, ...(restore ? ["-t", "1707407047"] : [])],
        exitCode: 0,
        routes: successRoutes(1_707_407_047),
      });
    }
    for (const legacy of restore ? ["json", "yaml", "pretty"] : ["json", "yaml"]) {
      cases.push({
        name: `${format}/denied/${legacy}`,
        format,
        args: [...args, "--yes", "-o", legacy],
        exitCode: 1,
        routes: denied,
      });
    }
    if (!restore) {
      cases.push(
        {
          name: `${format}/invalid`,
          format,
          args: ["--output-format", format, "BADREF"],
          exitCode: 1,
          routes: {},
        },
        {
          name: `${format}/not-found`,
          format,
          args: [...args, "--yes"],
          exitCode: 1,
          routes: { [route]: { required: true, status: 404, body: {} } },
        },
      );
    }
  }
  return {
    name: command.join("-"),
    argv: command,
    cases: cases.map((c) => ({
      ...c,
      routes: {
        [`GET ${project}`]: { status: 404, body: {} },
        "GET /v1/projects/BADREF": { status: 404, body: {} },
        ...c.routes,
      },
    })),
  };
}

export const projectsDelete = destructiveScenario(false);
export const backupsRestore = destructiveScenario(true);
