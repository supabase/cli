import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
export const encryption: Scenario = {
  name: "encryption",
  argv: ["encryption"],
  cases: (["get-root-key", "update-root-key"] as const).flatMap((leaf) =>
    (["json", "stream-json", "text"] as const).flatMap((format) => {
      const update = leaf === "update-root-key";
      return (update ? ["ok", "denied", "no-consent"] : ["ok", "denied"]).map(
        (name): ScenarioCase => ({
          name: `${leaf}/${format}/${name}`,
          format,
          args: [
            leaf,
            `--remote=${ref}`,
            "--output-format",
            format,
            ...(name === "no-consent" ? [] : ["--yes"]),
          ],
          exitCode: name === "ok" ? 0 : 1,
          routes: {
            [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } },
            ...(name === "no-consent"
              ? {}
              : {
                  [`${update ? "PUT" : "GET"} /v1/projects/${ref}/pgsodium`]: {
                    required: true,
                    status: name === "ok" ? 200 : 403,
                    expectedRequestBody: update ? { root_key: "" } : undefined,
                    body:
                      name === "ok"
                        ? { root_key: "synthetic-fixture-key" }
                        : { message: "Forbidden" },
                  },
                }),
          },
        }),
      );
    }),
  ),
};
