import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const id = "0b0d48f6-878b-4190-88d7-2ca33ed800bc";
const project = `/v1/projects/${ref}`;
const providers = `${project}/config/auth/sso/providers`;
const provider = {
  id,
  saml: { entity_id: "https://example.com", metadata_xml: "<EntityDescriptor/>" },
  domains: [{ domain: "example.com" }],
  created_at: "2023-03-28T13:50:14.464Z",
  updated_at: "2023-03-28T13:50:14.464Z",
};
const methods = { list: "GET", show: "GET", add: "POST", update: "PUT", remove: "DELETE" };

export const sso: Scenario = {
  name: "sso",
  argv: ["sso"],
  cases: (["info", "list", "show", "add", "update", "remove"] as const).flatMap((leaf) =>
    (["json", "stream-json", "text"] as const).flatMap((format) => {
      const single = leaf === "show" || leaf === "remove" || leaf === "update";
      const path = single ? `${providers}/${id}` : providers;
      const run = (name: string, args: string[] = [], raw = false): ScenarioCase => {
        const denied = name.includes("denied");
        const refusal = name === "no-consent";
        const failed = denied || refusal || (leaf === "show" && name === "env");
        return {
          name: `${leaf}/${format}/${name}`,
          format: raw && !failed ? "text" : format,
          exitCode: failed ? 1 : 0,
          // SAML URLs follow the profile's project host. The captures were recorded on production.
          projectHost: "supabase.co",
          args: [
            leaf,
            ...(single ? [id] : []),
            ...(leaf === "add" ? ["--type", "saml"] : []),
            ...(leaf === "update" ? ["--domains", "new.example.com"] : []),
            `--remote=${ref}`,
            ...(refusal ? [] : ["--yes"]),
            "--output-format",
            format,
            ...args,
          ],
          routes: {
            [`GET ${project}`]: { body: { ref, id: ref, name: "Fixture" } },
            ...(leaf === "update" ? { [`GET ${path}`]: { required: true, body: provider } } : {}),
            ...(leaf === "info" || refusal
              ? {}
              : {
                  [`${methods[leaf]} ${path}`]: {
                    required: true,
                    status: denied ? 403 : 200,
                    expectedRequestBody:
                      leaf === "add"
                        ? { type: "saml" }
                        : leaf === "update"
                          ? { domains: ["new.example.com"] }
                          : undefined,
                    body: denied
                      ? { message: "Forbidden" }
                      : leaf === "list"
                        ? { items: [provider] }
                        : provider,
                  },
                }),
          },
        };
      };
      if (format === "text")
        return [
          run("ok"),
          ...(["add", "update", "remove"].includes(leaf) ? [run("no-consent")] : []),
        ];
      return [
        run("ok"),
        ...(leaf === "info" ? [] : [run("denied"), run("mixed-denied", ["-o", "yaml"])]),
        ...["json", "yaml", "toml", "env"].map((flag) => run(flag, ["-o", flag], true)),
        ...(leaf === "show"
          ? [
              run("metadata", ["--metadata"], true),
              run("metadata-env", ["--metadata", "-o", "env"], true),
            ]
          : []),
      ];
    }),
  ),
};

export const ssoFailures: Scenario = {
  ...sso,
  name: "sso-failures",
  cases: sso.cases.flatMap((c): ScenarioCase[] => {
    if (c.name.endsWith("/json/denied")) {
      return [
        {
          ...c,
          name: c.name.replace("/json/", "/text/"),
          format: "text",
          args: c.args?.map((arg) => (arg === "json" ? "text" : arg)),
        },
      ];
    }
    if (!c.name.endsWith("/mixed-denied")) return [];
    return [
      {
        ...c,
        name: c.name.replace("mixed-denied", "missing-token"),
        args: [...(c.args ?? []), "--agent=yes"],
        withoutAccessToken: true,
        dashboardOnServer: true,
        routes: {},
      },
    ];
  }),
};
