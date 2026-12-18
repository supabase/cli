import { describe, expect, it } from "@effect/vitest";
import { entry, indexOf } from "./engine.test-helper.ts";
import { negates, userTerms } from "./query.ts";
import { matchCommands, shownCommands } from "./rank.ts";

describe("command search query terms", () => {
  it("joins log in into login when login is a command word", () => {
    const withLogin = indexOf([entry("login"), entry("logout")]);
    const withoutLogin = indexOf([entry("logout")]);

    expect(userTerms("log in to supabase", withLogin.vocabulary)).toEqual(["login", "supabase"]);
    expect(userTerms("log in to supabase", withoutLogin.vocabulary)).toEqual(["log", "supabase"]);
  });

  it("expands undo to down but never down to undo", () => {
    const index = indexOf([
      entry("migration down", { summary: "Remove the latest migration" }),
      entry("tools rewind", { summary: "Undo the last change" }),
    ]);
    const keys = (query: string) =>
      shownCommands(matchCommands(index, userTerms(query, index.vocabulary)))
        .map(({ indexed }) => indexed.key)
        .toSorted();

    expect(keys("undo")).toEqual(["migration down", "tools rewind"]);
    expect(keys("down")).toEqual(["migration down"]);
  });

  it("ignores terms after the 32nd and text after 500 characters", () => {
    const vocabulary = new Set<string>();
    const names = Array.from(
      { length: 40 },
      (_unused, at) => `term${String(at + 1).padStart(2, "0")}`,
    );
    const longWords = ["a", "b", "c"].map((letter) => letter.repeat(200));

    expect(userTerms(names.join(" "), vocabulary)).toEqual(names.slice(0, 32));
    expect(userTerms(longWords.join(" "), vocabulary)).toEqual(longWords.slice(0, 2));
    expect(userTerms("a".repeat(600), vocabulary)).toEqual(["a".repeat(500)]);

    const endsAtLimit = [`${"a".repeat(200)} ${"b".repeat(200)} ${"c".repeat(98)}`, "d".repeat(50)];
    expect(userTerms(endsAtLimit.join(" "), vocabulary)).toEqual([
      "a".repeat(200),
      "b".repeat(200),
      "c".repeat(98),
    ]);
  });

  it.each([
    ["deploy function without jwt verification", true],
    ["reset but don't seed", true],
    ["skipping the seed", true],
    ["turn off ssl enforcement", true],
    ["deploy --no-verify-jwt", true],
    ["deploy function with jwt verification", false],
    ["notify me when nothing changes", false],
    [`${"a".repeat(500)} without`, false],
  ])("reads a negating word in the query: %s", (query, expected) => {
    expect(negates(query)).toBe(expected);
  });
});
