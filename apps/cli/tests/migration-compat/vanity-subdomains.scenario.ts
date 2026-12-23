import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const domain = "example.com";
const path = `/v1/projects/${ref}/vanity-subdomain`;
const project = { [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } } };
const operations = [
  {
    leaf: "get",
    route: `GET ${path}`,
    body: { status: "custom-domain-used", custom_domain: domain },
  },
  {
    leaf: "check-availability",
    route: `POST ${path}/check-availability`,
    body: { available: false },
  },
  { leaf: "activate", route: `POST ${path}/activate`, body: { custom_domain: domain } },
  { leaf: "delete", route: `DELETE ${path}`, body: null },
];

export const vanitySubdomains: Scenario = {
  name: "vanity-subdomains",
  argv: ["vanity-subdomains"],
  cases: operations.flatMap(({ leaf, route, body }) =>
    (["json", "stream-json", "text"] as const).flatMap((format) => {
      const desired = leaf === "activate" || leaf === "check-availability";
      const run = (name: string, legacy?: string): ScenarioCase => {
        const denied = name.endsWith("denied");
        const gate = name.endsWith("gate");
        const missing = name === "missing";
        const consent = name === "no-consent";
        const raw = legacy !== undefined && (legacy !== "pretty" || leaf === "delete");
        return {
          name: `${leaf}/${format}/${name}`,
          format: raw && !denied && !gate ? "text" : format,
          exitCode: denied || gate || missing || consent ? 1 : 0,
          args: [
            leaf,
            `--remote=${ref}`,
            ...(format === "text" && legacy ? [] : ["--output-format", format]),
            ...(gate ? [] : ["--experimental"]),
            ...(consent ? [] : ["--yes"]),
            ...(desired && !missing ? ["--desired-subdomain", domain] : []),
            ...(legacy ? ["-o", legacy] : []),
          ],
          routes: gate
            ? {}
            : missing || consent
              ? project
              : {
                  ...project,
                  [route]: {
                    required: true,
                    expectedRequestBody: desired ? { vanity_subdomain: domain } : undefined,
                    status: denied ? 403 : 200,
                    body: denied
                      ? { message: "Forbidden" }
                      : name === "unset"
                        ? { status: "not-used" }
                        : body,
                  },
                },
        };
      };
      const common = [
        run("ok"),
        ...(leaf === "activate" || leaf === "delete" ? [run("no-consent")] : []),
      ];
      if (format === "text") {
        return [
          ...common,
          ...(leaf === "get"
            ? [run("standalone-yaml", "yaml"), run("standalone-denied", "yaml")]
            : []),
          ...(leaf === "delete" ? [run("standalone-json", "json")] : []),
        ];
      }
      return [
        ...common,
        run("denied"),
        run("mixed-denied", "yaml"),
        run("gate"),
        run("invalid-before-gate", "table"),
        ...(desired ? [run("missing")] : []),
        ...(leaf === "get" ? [run("unset")] : []),
        ...["pretty", "json", "yaml", "toml", "env"].map((o) => run(`raw-${o}`, o)),
      ];
    }),
  ),
};
