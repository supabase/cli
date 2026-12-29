import type { Scenario, ScenarioCase } from "./scenario.ts";

const names = [
  "bloat",
  "blocking",
  "cache-hit",
  "calls",
  "collation-drift",
  "db-stats",
  "index-sizes",
  "index-stats",
  "index-usage",
  "locks",
  "long-running-queries",
  "outliers",
  "replication-slots",
  "role-configs",
  "role-connections",
  "role-stats",
  "seq-scans",
  "table-record-counts",
  "table-sizes",
  "table-stats",
  "toast-sizes",
  "traffic-profile",
  "unused-indexes",
  "vacuum-stats",
  "xid-age",
];

export const inspectDb: Scenario = {
  name: "inspect-db",
  argv: ["inspect", "db"],
  cases: names.flatMap((name) =>
    (["json", "stream-json"] as const).flatMap((format) =>
      (["empty", "populated", "failure"] as const).map((outcome): ScenarioCase => ({
        name: `${name}/${format}/${outcome}`,
        format,
        routes: {},
        args: [name, "--agent=no", "--output-format", "<format>", "<pg>"],
        exitCode: outcome === "failure" ? 1 : 0,
        pg:
          outcome === "failure"
            ? { type: "error", error: { code: "42501", message: "fixture query denied" } }
            : {
                type: "fixture",
                fixture: {
                  columns: ["name", "server_version_num"],
                  typeOids: [25, 23],
                  rows: outcome === "empty" ? [] : [["fixture", "150000"]],
                },
              },
      })),
    ),
  ),
};
