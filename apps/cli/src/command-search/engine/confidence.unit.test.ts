import { describe, expect, it } from "@effect/vitest";
import { margin } from "./confidence.ts";
import { searchIndex } from "./engine.ts";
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

    expect(margin(afterGroup)).toBe(0.5);
    expect(margin(afterLeaf)).toBeCloseTo(0.2, 10);
    expect(margin([hit("db push", 10)])).toBe(1);
    expect(margin([])).toBe(0);
  });
});
