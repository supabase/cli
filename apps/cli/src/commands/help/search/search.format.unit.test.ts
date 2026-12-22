import { describe, expect, it } from "@effect/vitest";

import { formatHelpSearch } from "./search.format.ts";
import type { HelpSearchMatch } from "./search.result.ts";

const branchesCreate: HelpSearchMatch = {
  path: ["branches", "create"],
  command: "supabase branches create",
  summary: "Create a preview branch",
  runnable: true,
  target: "hosted",
  effect: "write",
  stability: "stable",
  availability: { enabled: true, requires: null, enable: null },
  flags: [{ name: "with-data", summary: "Clone data from the parent project" }],
};

const branches: HelpSearchMatch = {
  ...branchesCreate,
  path: ["branches"],
  command: "supabase branches",
  summary: "Manage preview branches",
  runnable: false,
  target: null,
  effect: null,
  flags: [],
};

const warehouseQuery: HelpSearchMatch = {
  path: ["warehouse", "query"],
  command: "supabase warehouse query",
  summary: "Query the data warehouse",
  runnable: true,
  target: "hosted",
  effect: "read",
  stability: "experimental",
  availability: {
    enabled: false,
    requires: "experimental.warehouse",
    enable: "Set SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED=1.",
  },
  flags: [{ name: "format", summary: "Result format", value: "csv" }],
};

const FOOTER = "Run `supabase <command> --help` for its flags and what it returns.";

describe("formatHelpSearch", () => {
  it("prints one aligned line per match with its flags indented beneath, and what a match changes", () => {
    expect(formatHelpSearch({ matches: [branchesCreate, branches], confident: true })).toBe(
      [
        "supabase branches create   Create a preview branch   hosted · write",
        "    --with-data            Clone data from the parent project",
        "supabase branches          Manage preview branches   (group)",
        "",
        FOOTER,
        "",
      ].join("\n"),
    );
  });

  it("says no confident match before the closest commands", () => {
    expect(formatHelpSearch({ matches: [branches], confident: false })).toBe(
      [
        "No confident match. Closest commands:",
        "supabase branches   Manage preview branches   (group)",
        "",
        FOOTER,
        "",
      ].join("\n"),
    );
  });

  it("marks an experimental match and says how to enable a gated one, with a chosen value", () => {
    expect(formatHelpSearch({ matches: [warehouseQuery], confident: true })).toBe(
      [
        "supabase warehouse query   Query the data warehouse   hosted · experimental",
        "    --format csv           Result format",
        "    not enabled: Set SUPABASE_EXPERIMENTAL_WAREHOUSE_ENABLED=1.",
        "",
        FOOTER,
        "",
      ].join("\n"),
    );
  });

  it("points to root help when nothing matches", () => {
    expect(formatHelpSearch({ matches: [], confident: false })).toBe(
      "No command matches those words. Run `supabase --help` to browse commands.\n",
    );
  });
});
