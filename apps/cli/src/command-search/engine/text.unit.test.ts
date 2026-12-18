import { describe, expect, it } from "@effect/vitest";
import { indexTerm, queryTerm } from "./text.ts";

describe("command search text", () => {
  it.each([
    ["databases", "database"],
    ["migrations", "migration"],
    ["queries", "query"],
    ["deploying", "deploy"],
    ["setting", "set"],
    ["access", "access"],
    ["missing", "miss"],
    ["accessing", "access"],
    ["polling", "poll"],
    ["buzzing", "buzz"],
    ["miss", "miss"],
    ["poll", "poll"],
    ["Functions", "function"],
  ])("normalises terms the same way in documents and queries: %s", (word, stemmed) => {
    expect(indexTerm(word)).toBe(stemmed);
    expect(queryTerm(word)).toEqual([stemmed]);
  });

  it.each(["run", "running", "the", "a", "I", ""])(
    "drops %j as a stopword or a one-letter term in documents and queries",
    (word) => {
      expect(indexTerm(word)).toBeNull();
      expect(queryTerm(word)).toBeNull();
    },
  );
});
