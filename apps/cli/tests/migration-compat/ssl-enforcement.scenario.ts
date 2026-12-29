import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
export const sslEnforcement: Scenario = {
  name: "ssl-enforcement",
  argv: ["ssl-enforcement"],
  cases: (["get", "update"] as const).flatMap((leaf) =>
    (["json", "stream-json", "text"] as const).flatMap((format) => {
      const update = leaf === "update";
      const run = (
        name: string,
        args: string[],
        exitCode: number,
        request: "ok" | "denied" | "none" | "project-only",
        stdout: ScenarioCase["format"] = format,
      ): ScenarioCase => ({
        name: `${leaf}/${format}/${name}`,
        format: stdout,
        exitCode,
        args: [
          leaf,
          ...(format === "text" ? [] : ["--output-format", format]),
          `--remote=${ref}`,
          ...(name === "no-consent" ? [] : ["--yes"]),
          ...(name.includes("gate") ? [] : ["--experimental"]),
          ...(update && !["disable", "neither"].includes(name)
            ? ["--enable-db-ssl-enforcement"]
            : []),
          ...args,
        ],
        routes:
          request === "none"
            ? {}
            : request === "project-only"
              ? { [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } } }
              : {
                  [`${update ? "PUT" : "GET"} /v1/projects/${ref}/ssl-enforcement`]: {
                    required: true,
                    status: request === "denied" ? 403 : 200,
                    expectedRequestBody: update
                      ? { requestedConfig: { database: name !== "disable" } }
                      : undefined,
                    body:
                      request === "denied"
                        ? { message: "Forbidden" }
                        : {
                            currentConfig: { database: name !== "disable" },
                            appliedSuccessfully: true,
                          },
                  },
                  [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } },
                },
      });
      if (format === "text") {
        return [
          run("ok", [], 0, "ok"),
          ...(update ? [run("no-consent", [], 1, "project-only")] : []),
        ];
      }
      return [
        run("ok", [], 0, "ok"),
        run("denied", [], 1, "denied"),
        run("mixed-denied", ["-o", "yaml"], 1, "denied"),
        run("gate", [], 1, "none"),
        run("invalid-before-gate", ["-o", "table"], 1, "none"),
        ...(["pretty", "json", "yaml", "toml", "env"] as const).map((o) =>
          run(`raw-${o}`, ["-o", o], 0, "ok", o === "pretty" ? format : "text"),
        ),
        ...(update
          ? [
              run("both", ["--disable-db-ssl-enforcement"], 1, "none"),
              run("neither", [], 1, "none"),
              run("disable", ["--disable-db-ssl-enforcement"], 0, "ok"),
            ]
          : []),
      ];
    }),
  ),
};
