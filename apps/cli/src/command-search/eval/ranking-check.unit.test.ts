import { describe, expect, it } from "@effect/vitest";
import type { QuerySet } from "./query-set.ts";
import { groupedRank, scoreSet, type ScoredRun } from "./ranking-check.ts";

const shown = (path: string, ...flags: ReadonlyArray<string>): ScoredRun["matches"][number] => ({
  entry: { path: path.split(" ") },
  flags: flags.map((name) => {
    const [flag, value] = name.split("=");
    return value === undefined ? { flag: { name } } : { flag: { name: flag ?? name }, value };
  }),
});

describe("command search ranking check", () => {
  it("computes each query's rank, top-1, top-3, recall@10, MRR, confident wrong and negatives rejected from hand-built outcomes", () => {
    const filler = Array.from({ length: 10 }, (_unused, at) => shown(`filler${at}`));
    const set: QuerySet = {
      id: "hand-built",
      queries: [
        { q: "first", expect: ["db push"], kind: "command" },
        { q: "second", expect: ["db reset"], kind: "command" },
        { q: "third", expect: ["gen types"], kind: "command" },
        { q: "fourth", expect: ["login"], kind: "command" },
        { q: "fifth", expect: ["db push --dry-run"], kind: "flag" },
        { q: "sixth", negative: true },
        { q: "seventh", negative: true },
      ],
    };
    const outcomes: Record<string, ScoredRun> = {
      first: { matches: [shown("db push")], confident: true },
      second: { matches: [shown("db push"), shown("db reset")], confident: true },
      third: { matches: [], confident: false },
      fourth: { matches: [...filler, shown("login")], confident: false },
      fifth: { matches: [shown("db push", "dry-run")], confident: false },
      sixth: { matches: [shown("db push")], confident: true },
      seventh: { matches: [shown("db push")], confident: false },
    };

    const score = scoreSet(set, (query) => outcomes[query] ?? { matches: [], confident: false });

    expect(score).toEqual({
      overall: { positives: 5, top1: 2, top3: 3, recall10: 3, confidentWrong: 1, mrr: 0.5182 },
      command: { positives: 4, top1: 1, top3: 2, recall10: 2, confidentWrong: 1, mrr: 0.3977 },
      flag: { positives: 1, top1: 1, top3: 1, recall10: 1, confidentWrong: 0, mrr: 1 },
      negatives: 2,
      negativesRejected: 1,
      queries: [
        { q: "first", rank: 1, confident: true },
        { q: "second", rank: 2, confident: true, miss: true },
        { q: "third", rank: 0, confident: false, miss: true },
        { q: "fourth", rank: 11, confident: false, miss: true },
        { q: "fifth", rank: 1, confident: false },
        { q: "sixth", confident: true, miss: true },
        { q: "seventh", confident: false },
      ],
    });
  });

  it("counts a flag query as found only when its flag is shown under its command", () => {
    const expected = ["db push --dry-run"];

    expect(groupedRank([shown("db push", "dry-run")], expected)).toBe(1);
    expect(groupedRank([shown("db push", "include-all")], expected)).toBe(0);
    expect(groupedRank([shown("db push"), shown("db reset", "dry-run")], expected)).toBe(0);
    expect(groupedRank([shown("db reset", "dry-run"), shown("db push", "dry-run")], expected)).toBe(
      2,
    );
  });

  it("counts a flag id that names a choice as found only with that choice shown", () => {
    const expected = ["gen types --lang=python"];

    expect(groupedRank([shown("gen types", "lang=python")], expected)).toBe(1);
    expect(groupedRank([shown("gen types", "lang=swift")], expected)).toBe(0);
    expect(groupedRank([shown("gen types", "lang")], expected)).toBe(0);
    expect(
      groupedRank([shown("gen types", "lang=swift"), shown("gen types", "lang=python")], expected),
    ).toBe(2);
  });

  it("counts a match that shows a rejected flag as not answering the query", () => {
    const expected = ["db schema declarative sync --no-apply"];
    const rejected = ["db schema declarative sync --apply"];
    const sync = "db schema declarative sync";

    expect(groupedRank([shown(sync, "no-apply")], expected, rejected)).toBe(1);
    expect(groupedRank([shown(sync, "no-apply", "apply")], expected, rejected)).toBe(0);
    expect(groupedRank([shown(sync, "apply", "no-apply")], expected, rejected)).toBe(0);
    expect(groupedRank([shown(sync, "apply")], ["db schema declarative sync"], rejected)).toBe(0);
    expect(groupedRank([shown(sync)], ["db schema declarative sync"], rejected)).toBe(1);
  });
});
