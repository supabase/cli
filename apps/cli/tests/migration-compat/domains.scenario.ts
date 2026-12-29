import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `/v1/projects/${ref}`;
const hostname = "shop.example.com";
const response = {
  status: "5_services_reconfigured",
  custom_hostname: hostname,
  data: {
    success: true,
    errors: [],
    messages: [],
    result: {
      id: "id-1",
      hostname,
      ssl: { status: "active", validation_records: [] },
      ownership_verification: { type: "txt", name: "n", value: "v" },
      custom_origin_server: "abc.supabase.co",
      status: "active",
    },
  },
};

export const domains: Scenario = {
  name: "domains",
  argv: ["domains"],
  cases: ["get", "activate", "reverify", "delete", "create"].flatMap((leaf) =>
    (["json", "stream-json", "text"] as const).flatMap((format) => {
      const post = leaf === "activate" || leaf === "reverify";
      const method = post ? "POST" : leaf === "get" ? "GET" : "DELETE";
      const route = `${method} ${project}/custom-hostname${post ? `/${leaf}` : ""}`;
      const run = (name: string, legacy?: string): ScenarioCase => {
        const removed = name === "removed";
        const denied = name.includes("denied");
        return {
          name: `${leaf}/${format}/${name}`,
          format: legacy && legacy !== "pretty" && !denied ? "text" : format,
          args: [
            leaf,
            `--remote=${ref}`,
            "--yes",
            ...(leaf === "create" ? ["--custom-hostname", hostname] : []),
            ...(format === "text" ? [] : ["--output-format", format]),
            ...(legacy ? ["-o", legacy] : []),
            ...(removed ? ["--include-raw-output"] : []),
          ],
          withoutAccessToken: removed,
          exitCode: denied || removed ? 1 : 0,
          routes: removed
            ? {}
            : {
                [`GET ${project}`]: { body: { ref, id: ref, name: "Fixture" } },
                [route]: {
                  required: true,
                  status: denied ? 403 : post ? 201 : 200,
                  body: denied ? { message: "Forbidden" } : leaf === "delete" ? {} : response,
                },
              },
        };
      };
      // Create's fixed DNS-over-HTTPS endpoint requires the injected client in its integration tests.
      if (leaf === "create") return [run("removed")];
      return [
        run("ok"),
        run("denied"),
        run("removed"),
        ...["pretty", "json", "yaml", "toml", "env"].map((flag) => run(`raw-${flag}`, flag)),
        ...(format === "text" ? [] : [run("mixed-denied", "yaml")]),
      ];
    }),
  ),
};
