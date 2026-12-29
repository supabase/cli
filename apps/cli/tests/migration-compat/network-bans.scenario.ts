import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const path = `/v1/projects/${ref}/network-bans`;
function bansScenario(leaf: "get" | "remove"): Scenario {
  const get = leaf === "get";
  const key = get ? `POST ${path}/retrieve` : `DELETE ${path}`;
  return {
    name: `network-bans-${leaf}`,
    argv: ["network-bans", leaf],
    cases: (["json", "stream-json"] as const).flatMap((format): ScenarioCase[] => {
      const base = ["--output-format", format, `--remote=${ref}`, "--yes"];
      const run = (
        name: string,
        args: string[],
        exitCode: number,
        request: "none" | "ok" | "empty" | "denied" | "ips",
        stdout: ScenarioCase["format"] = format,
        experimental = true,
      ): ScenarioCase => ({
        name: `${format}/${name}`,
        format: stdout,
        args: [...base, ...(experimental ? ["--experimental"] : []), ...args],
        exitCode,
        routes:
          request === "none"
            ? name === "invalid-ip"
              ? {
                  [`GET /v1/projects/${ref}`]: {
                    body: { ref, id: ref, name: "Fixture" },
                    required: true,
                  },
                }
              : {}
            : {
                [key]: {
                  required: true,
                  status: request === "denied" ? 403 : get ? 201 : 200,
                  expectedRequestBody:
                    request === "ips"
                      ? {
                          ipv4_addresses: ["192.0.2.1", "192.0.2.2", "192.0.2.3"],
                          requester_ip: false,
                        }
                      : undefined,
                  body:
                    request === "denied"
                      ? { message: "Forbidden" }
                      : get
                        ? { banned_ipv4_addresses: request === "empty" ? [] : ["192.0.2.1"] }
                        : null,
                },
                [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } },
              },
      });
      return [
        run("ok", [], 0, "ok"),
        run("denied", [], 1, "denied"),
        run("mixed-denied", ["-o", "yaml"], 1, "denied"),
        run("gate", [], 1, "none", format, false),
        run("bad-format-before-gate", ["-o", "bad"], 1, "none", format, false),
        run("unsupported-format-before-gate", ["-o", "table"], 1, "none", format, false),
        ...(["pretty", "json", "toml", "yaml", "env"] as const).map((o) =>
          run(
            `raw-${o}`,
            ["-o", o],
            get && o === "env" ? 1 : 0,
            "ok",
            get && o === "env" ? format : "text",
          ),
        ),
        ...(get
          ? [run("empty", [], 0, "empty"), run("env-denied", ["-o", "env"], 1, "denied")]
          : [
              run(
                "ips",
                ["--db-unban-ip", "192.0.2.1,192.0.2.2", "--db-unban-ip", "192.0.2.3"],
                0,
                "ips",
              ),
              run("invalid-ip", ["--db-unban-ip", "invalid"], 1, "none"),
            ]),
      ];
    }),
  };
}
export const networkBansGet = bansScenario("get");
export const networkBansRemove = bansScenario("remove");
