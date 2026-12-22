import { describe, expect, it } from "@effect/vitest";
import { searchIndex } from "./engine.ts";
import { entry, indexOf } from "./engine.test-helper.ts";

describe("command search outcome", () => {
  const index = indexOf([
    entry("db start", { summary: "Start the database" }),
    entry("db reset", { summary: "Reset the database" }),
    entry("deploy", { summary: "Ship code", flags: [{ name: "prune" }, { name: "level" }] }),
    entry("logs", { summary: "Read output", flags: [{ name: "level" }] }),
    entry("alpha get", { summary: "Read a widget" }),
    entry("beta get", { summary: "Read a widget" }),
    ...Array.from({ length: 8 }, (_unused, at) => entry(`filler${at}`)),
  ]);

  it.each([
    ["db start", "command", undefined],
    ["db start --prune", "command", undefined],
    ["--prune", "flag", undefined],
    ["reset the database", "ranked", undefined],
    ["reset code --prune", "flag", "margin"],
    ["--level", "flag", "flag"],
    ["--output", "ranked", "flag"],
    ["never reset the database", "ranked", "ruled-out"],
    ["reset frobnicate quux", "ranked", "coverage"],
    ["read a widget", "ranked", "margin"],
  ])("says how it found the top match and why it is weak: %s", (query, matchKind, weakness) => {
    const outcome = searchIndex(index, query, { limit: 10 });

    expect([outcome.matchKind, outcome.weakness]).toEqual([matchKind, weakness]);
    expect(outcome.confident).toBe(weakness === undefined);
  });

  it("has neither for a query that matches nothing", () => {
    const outcome = searchIndex(index, "frobnicate", { limit: 10 });

    expect(outcome).toMatchObject({ matches: [], confident: false, unmatchedTermCount: 1 });
    expect(outcome.matchKind).toBeUndefined();
    expect(outcome.weakness).toBeUndefined();
  });

  it("counts the words that match nothing, a typo of a known word aside", () => {
    const unmatched = (query: string) =>
      searchIndex(index, query, { limit: 10 }).unmatchedTermCount;

    expect(unmatched("reset the databsae")).toBe(0);
    expect(unmatched("reset the database frobnicate quux")).toBe(2);
    // "wipe" expands to "reset".
    expect(unmatched("wipe everything")).toBe(1);
  });
});
