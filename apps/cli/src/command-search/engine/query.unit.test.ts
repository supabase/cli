import { describe, expect, it } from "@effect/vitest";
import { entry, indexOf } from "./engine.test-helper.ts";
import { readQuery, userTerms } from "./query.ts";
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

  const padding = (count: number) => "zzzz ".repeat(count);

  it.each([
    ["deploy function without jwt verification", ["jwt", "verification"]],
    ["deploy function with jwt verification", []],
    ["deploy function with jwt verification and no import map", ["import", "map"]],
    ["stop without deleting data, keep the backup", ["deleting", "data"]],
    ["stop, do not skip the backup", []],
    ["do not disable ssl enforcement", []],
    ["push migrations without seed without roles", ["seed", "roles"]],
    ["push migrations no seed no roles", ["seed", "roles"]],
    ["reset but don't seed", ["seed"]],
    ["skipping the seed", ["seed"]],
    ["turn off ssl enforcement", ["ssl", "enforcement"]],
    // A spelled flag is a name: its `no` negates nothing.
    ["deploy --no-verify-jwt --import-map deno.json", []],
    ["deploy no-verify-jwt", ["verify", "jwt"]],
    ["notify me when nothing changes", []],
    [`${padding(30)}without jwt`, ["jwt"]],
    [`${padding(32)}without jwt`, []],
  ])("reads the terms a negating word governs: %s", (query, negated) => {
    expect(readQuery(query, new Set()).negated).toEqual(negated);
  });

  it("reads the value given right after a flag the query spells out, up to the 32nd term", () => {
    const given = (query: string) => [...readQuery(query, new Set()).given];

    expect(given("branches create --size large")).toEqual([["size", "large"]]);
    expect(given("logs --level=log")).toEqual([["level", "log"]]);
    expect(given("logs --level --size large")).toEqual([["size", "large"]]);
    expect(given("filter logs by level")).toEqual([]);
    expect(given(`${padding(31)}--size large`)).toEqual([]);
    // Read as written: a digit segment or a stopword does not stop a value from being given.
    expect(given("branches create --region eu-west-1")).toEqual([["region", "eu-west-1"]]);
    expect(given("functions serve --inspect-mode=run")).toEqual([["inspect-mode", "run"]]);
    // "log" is a kept term, but `--level=log` comes after the 32nd term.
    expect(given(`logs log ${padding(30)}--level=log`)).toEqual([]);
  });

  it("reads the first word after a refusing one, up to a clause break", () => {
    const refused = (query: string) => readQuery(query, new Set()).refused;

    expect(refused("don't ever delete the branch")).toEqual(["ever"]);
    expect(refused("never to delete the branch")).toEqual(["delete"]);
    expect(refused("no, delete the branch")).toEqual([]);
    expect(refused("disable telemetry and skip seed --no-verify-jwt")).toEqual([]);
  });

  it("reads the flags a query spells out among the kept terms", () => {
    const spelled = (query: string) => [...readQuery(query, new Set()).spelled];

    expect(spelled("deploy --no-verify-jwt --import-map deno.json")).toEqual([
      "no-verify-jwt",
      "import-map",
    ]);
    expect(spelled("deploy no verify jwt")).toEqual([]);
    // Both words of the query are stopwords, and the last name holds a colon.
    expect(spelled("logs --from --to")).toEqual(["from", "to"]);
    expect(spelled("compute push --secrets-scope:custom")).toEqual(["secrets-scope:custom"]);
    expect(spelled(`${padding(32)}--import-map`)).toEqual([]);
  });
});
