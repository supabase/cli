import type { Scenario, ScenarioCase } from "./scenario.ts";

const ref = "abcdefghijklmnopqrst";
const project = `/v1/projects/${ref}`;
const formats = ["json", "stream-json"] as const;
const finding = {
  name: "rls_disabled_in_public",
  title: "RLS disabled",
  level: "ERROR",
  facing: "EXTERNAL",
  categories: ["SECURITY"],
  description: "Fixture description",
  detail: "Fixture detail",
  remediation: "https://example.invalid/docs",
  cache_key: "fixture",
};

const detailedFinding = {
  ...finding,
  categories: [],
  metadata: { schema: "public", name: "example", type: "table" },
};

export const dbAdvisors: Scenario = {
  name: "db-advisors",
  argv: ["db", "advisors", "--agent=no", "--output-format", "<format>"],
  cases: formats.flatMap((format) =>
    ["all", "empty", "threshold", "denied", "details"].map((kind): ScenarioCase => ({
      name: `${format}/${kind}`,
      format,
      exitCode: kind === "threshold" || kind === "denied" ? 1 : 0,
      args: [`--remote=${ref}`, ...(kind === "threshold" ? ["--fail-on", "warn"] : [])],
      routes: {
        [`GET ${project}/advisors/security`]: {
          required: true,
          body: { lints: kind === "empty" ? [] : [kind === "details" ? detailedFinding : finding] },
        },
        [`GET ${project}/advisors/performance`]:
          kind === "denied"
            ? { required: true, status: 403, body: { message: "fixture denied" } }
            : { required: true, body: { lints: [] } },
        [`GET ${project}`]: { body: { id: ref, name: "fixture", organization_id: "example" } },
      },
    })),
  ),
};

export const dbLint: Scenario = {
  name: "db-lint",
  argv: ["db", "lint", "--agent=no", "--output-format", "<format>", "-s", "public", "<pg>"],
  cases: formats.flatMap((format) =>
    ["empty", "filtered", "issues", "threshold", "failure", "details"].map(
      (kind): ScenarioCase => ({
        name: `${format}/${kind}`,
        format,
        exitCode: kind === "threshold" || kind === "failure" ? 1 : 0,
        args:
          kind === "filtered"
            ? ["--level", "error"]
            : kind === "threshold"
              ? ["--fail-on", "warning"]
              : [],
        routes: {},
        pg:
          kind === "failure"
            ? { type: "error", error: { code: "42501", message: "fixture denied" } }
            : {
                type: "fixture",
                fixture: {
                  columns: ["proname", "plpgsql_check_function"],
                  typeOids: [25, 25],
                  rows:
                    kind === "empty"
                      ? []
                      : [
                          [
                            "example",
                            JSON.stringify({
                              issues: [
                                {
                                  level: "warning",
                                  message: "fixture warning",
                                  sqlState: "42703",
                                  ...(kind === "details"
                                    ? {
                                        statement: { lineNumber: "6", text: "RETURN QUERY" },
                                        query: { position: "8", text: "SELECT missing_column" },
                                      }
                                    : {}),
                                },
                              ],
                            }),
                          ],
                        ],
                },
              },
      }),
    ),
  ),
};
