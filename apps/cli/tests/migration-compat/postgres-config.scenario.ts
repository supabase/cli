import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const endpoint = `/v1/projects/${ref}/config/database/postgres`;
const stored = { shared_buffers: "1GB", max_connections: 100 };

export const postgresConfig: Scenario = {
  name: "postgres-config",
  argv: ["postgres-config"],
  cases: (["get", "update", "delete"] as const).flatMap((leaf) =>
    (["json", "stream-json", "text"] as const).flatMap((format) => {
      const run = (name: string, legacy?: string): ScenarioCase => {
        const gate = name.includes("gate");
        const denied = name.includes("denied");
        const replace = name === "replace";
        const mutate = leaf !== "get";
        const noRestart = name === "no-restart";
        const changes = {
          ...(replace ? {} : { shared_buffers: "1GB" }),
          ...(leaf === "update" ? { max_connections: 120 } : {}),
          ...(noRestart ? { restart_database: false } : {}),
        };
        return {
          name: `${leaf}/${format}/${name}`,
          format: legacy && legacy !== "pretty" && !denied && !gate ? "text" : format,
          args: [
            leaf,
            `--remote=${ref}`,
            "--yes",
            ...(gate ? [] : ["--experimental"]),
            ...(format === "text" ? [] : ["--output-format", format]),
            ...(legacy ? ["-o", legacy] : []),
            ...(mutate
              ? ["--config", leaf === "update" ? "max_connections=120" : "max_connections"]
              : []),
            ...(replace ? ["--replace-existing-overrides"] : []),
            ...(noRestart ? ["--no-restart"] : []),
          ],
          exitCode: denied || gate ? 1 : 0,
          routes: gate
            ? {}
            : {
                [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } },
                ...(replace
                  ? {}
                  : {
                      [`GET ${endpoint}`]: {
                        required: true,
                        status: denied && !mutate ? 403 : 200,
                        body: denied && !mutate ? { message: "Forbidden" } : stored,
                      },
                    }),
                ...(mutate
                  ? {
                      [`PUT ${endpoint}`]: {
                        required: true,
                        expectedRequestBody: changes,
                        status: denied ? 403 : 200,
                        body: denied ? { message: "Forbidden" } : changes,
                      },
                    }
                  : {}),
              },
        };
      };
      return [
        run("ok"),
        ...(format === "text"
          ? []
          : [
              run("denied"),
              run("mixed-denied", "yaml"),
              run("gate"),
              run("invalid-before-gate", "table"),
              ...["pretty", "json", "yaml", "toml", "env"].map((o) => run(`raw-${o}`, o)),
              ...(leaf === "update" ? [run("replace")] : []),
              ...(leaf !== "get" ? [run("no-restart")] : []),
            ]),
      ];
    }),
  ),
};

export const postgresConfigStandalone: Scenario = {
  ...postgresConfig,
  name: "postgres-config-standalone",
  cases: postgresConfig.cases
    .filter((c) => c.name.endsWith("/text/ok"))
    .map((c) => ({
      ...c,
      name: `${c.args?.[0]}/raw-json`,
      args: [...(c.args ?? []), "-o", "json"],
    })),
};

export const postgresConfigMissingToken: Scenario = {
  ...postgresConfig,
  name: "postgres-config-missing-token",
  cases: postgresConfig.cases
    .filter((c) => c.name.endsWith("/mixed-denied"))
    .map((c) => ({
      ...c,
      name: `${c.args?.[0]}/${c.format}/missing-token`,
      args: [...(c.args ?? []), "--agent=yes"],
      withoutAccessToken: true,
      // Not production, so the sign-up link shows it follows the profile's dashboard.
      dashboardUrl: "https://dashboard.example.test/app",
      routes: {},
    })),
};

export const postgresConfigMixedFailures: Scenario = {
  ...postgresConfig,
  name: "postgres-config-mixed-failures",
  cases: postgresConfig.cases
    .filter((c) => c.name.endsWith("/mixed-denied"))
    .flatMap((c) =>
      ["json", "env", "toml"].map((flag) => ({
        ...c,
        name: `${c.name}/${flag}`,
        args: c.args?.map((arg) => (arg === "yaml" ? flag : arg)),
      })),
    ),
};
