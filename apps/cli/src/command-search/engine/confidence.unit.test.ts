import { describe, expect, it } from "@effect/vitest";
import { margin } from "./confidence.ts";
import { searchIndex } from "./engine.ts";
import { committedIndex } from "./committed-index.test-helper.ts";
import { entry, hit, indexOf } from "./engine.test-helper.ts";

describe("command search confidence", () => {
  const entries = [
    entry("billing", { summary: "Open the billing page" }),
    ...["alpha", "beta", "gamma", "delta"].map((name) =>
      entry(`${name} list`, { summary: `List ${name} resources of the project` }),
    ),
    ...["one", "two", "three", "four", "five"].map((name) => entry(`${name} get`)),
  ];

  it("is not confident when only generic terms match", () => {
    const index = indexOf(entries);

    expect(searchIndex(index, "project", { limit: 10 }).confident).toBe(false);
    expect(searchIndex(index, "billing", { limit: 10 }).confident).toBe(true);
  });

  it("is not confident when the words it covers are common and the one it does not is unknown", () => {
    // Enough other commands that the shared words stay under the share that makes a word generic.
    const others = Array.from({ length: 16 }, (_unused, at) => `filler${at}`);
    const index = indexOf([
      entry("local start", { summary: "Start the local database" }),
      ...["reset", "dump", "lint"].map((name) =>
        entry(name, { summary: `${name} the local database` }),
      ),
      ...others.map((name) => entry(`${name} get`)),
    ]);
    const search = (query: string) => {
      const { matches, confident } = searchIndex(index, query, { limit: 10 });
      return [matches[0]?.entry.path.join(" "), confident];
    };

    expect(search("start local database")).toEqual(["local start", true]);
    // Two of its three words are covered, but four commands have those and none has "frobnicate".
    expect(search("frobnicate local database")).toEqual(["local start", false]);
  });

  it("returns no matches and no confidence for a limit below one", () => {
    const index = indexOf(entries);

    const [none, negative] = [0, -1].map((limit) => searchIndex(index, "billing", { limit }));

    expect(none?.matches).toEqual([]);
    expect(none?.confident).toBe(false);
    expect(negative?.matches).toEqual([]);
    expect(negative?.confident).toBe(false);
  });

  it("measures margin against the next command outside the top command's family", () => {
    const afterGroup = [hit("db", 10), hit("db push", 9.9), hit("db pull", 9.8), hit("login", 5)];
    const afterLeaf = [hit("db push", 10), hit("db", 9.9), hit("db pull", 8), hit("login", 5)];

    expect(margin(afterGroup[0], afterGroup)).toBe(0.5);
    expect(margin(afterLeaf[0], afterLeaf)).toBeCloseTo(0.2, 10);
    expect(margin(hit("db push", 10), [hit("db push", 10)])).toBe(1);
    expect(margin(undefined, [])).toBe(0);
  });

  it("counts a group left out of the list as a rival of the top match", () => {
    // `db` is left out because `db reset` matches, so `billing` is shown first; `db` still
    // outscores it, so the lead is negative rather than measured against `login`.
    const matches = [hit("db", 10), hit("billing", 8), hit("login", 5), hit("db reset", 2)];

    expect(margin(matches[1], matches)).toBeCloseTo(-0.25, 10);
  });

  it.each(["get the time in tokyo", "nuke local db"])(
    "is not confident on the committed surface about %s",
    (query) => {
      expect(searchIndex(committedIndex("legacy"), query, { limit: 10 }).confident).toBe(false);
    },
  );

  describe("a query that rules the top command out", () => {
    const index = committedIndex("legacy");

    it.each([
      ["don't disable telemetry", "telemetry disable"],
      ["do not disable the telemetry", "telemetry disable"],
      ["never delete the branch", "branches delete"],
    ])("is not confident: %s", (query, path) => {
      const { matches, confident } = searchIndex(index, query, { limit: 10 });

      expect(matches[0]?.entry.path.join(" ")).toBe(path);
      expect(confident).toBe(false);
    });

    it.each([
      ["disable telemetry", "telemetry disable"],
      ["delete the branch", "branches delete"],
      // What is ruled out is the seed, not the reset.
      ["reset my local database but don't seed", "db reset"],
      ["deploy function without jwt verification", "functions deploy"],
    ])("stays confident when it rules out something else, or nothing: %s", (query, path) => {
      const { matches, confident } = searchIndex(index, query, { limit: 10 });

      expect(matches[0]?.entry.path.join(" ")).toBe(path);
      expect(confident).toBe(true);
    });
  });
});
