import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const id = "0b0d48f6-878b-4190-88d7-2ca33ed800bc";
const snippet = {
  id,
  inserted_at: "2023-10-13T17:48:58.491Z",
  updated_at: "2023-10-13T17:48:58.491Z",
  type: "sql",
  visibility: "user",
  name: "Saved query",
  description: null,
  project: { id: 1, name: "Fixture" },
  owner: { id: 7, username: "owner" },
  updated_by: { id: 7, username: "owner" },
  favorite: false,
  extra: "preserve me",
};

export const snippets: Scenario = {
  name: "snippets",
  argv: ["snippets"],
  cases: (["list", "download"] as const).flatMap((leaf) => {
    const list = leaf === "list";
    const route = list ? `GET /v1/snippets?project_ref=${ref}` : `GET /v1/snippets/${id}`;
    const body = list
      ? { data: [snippet], cursor: "next", extra: true }
      : { ...snippet, content: { schema_version: "1.0.0", sql: "select 1;\n" } };
    return (["json", "stream-json", "text"] as const).flatMap((format) => {
      const run = (
        name: string,
        legacy?: string,
        outcome: "ok" | "denied" | "invalid" | "missing-token" | "empty" | "toml-error" = "ok",
      ): ScenarioCase => ({
        name: `${leaf}/${format}/${name}`,
        format:
          legacy && legacy !== "pretty" && (outcome === "ok" || outcome === "empty")
            ? "text"
            : format,
        exitCode: outcome === "ok" || outcome === "empty" ? 0 : 1,
        withoutAccessToken: outcome === "missing-token",
        dashboardOnServer: outcome === "missing-token",
        args: [
          leaf,
          ...(list ? [] : [outcome === "invalid" ? "bad" : id.replaceAll("-", "").toUpperCase()]),
          `--remote=${ref}`,
          ...(format === "text" ? [] : ["--output-format", format]),
          ...(legacy ? ["-o", legacy] : []),
          ...(outcome === "missing-token" ? ["--agent=yes"] : []),
        ],
        routes:
          outcome === "missing-token"
            ? {}
            : {
                [`GET /v1/projects/${ref}`]: { body: { ref, id: ref, name: "Fixture" } },
                ...(outcome === "invalid"
                  ? {}
                  : {
                      [route]: {
                        required: true,
                        status: outcome === "denied" ? 403 : 200,
                        body:
                          outcome === "denied"
                            ? { message: "Forbidden" }
                            : outcome === "empty"
                              ? { data: [] }
                              : body,
                      },
                    }),
              },
      });
      return [
        run("ok"),
        run("denied", undefined, "denied"),
        run("invalid", list ? "env" : undefined, "invalid"),
        run("mixed-denied", "yaml", "denied"),
        run("missing-token", "yaml", "missing-token"),
        ...["pretty", "json", "yaml", "toml", ...(list ? [] : ["env"])].map((flag) =>
          run(`raw-${flag}`, flag, list && flag === "toml" ? "empty" : "ok"),
        ),
        ...(list ? [run("toml-error", "toml", "toml-error")] : []),
      ];
    });
  }),
};
